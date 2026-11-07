import type { Logger } from "mioku";
import type { SearchHit, VectorServiceApi } from "mioku-service-vector";
import * as path from "node:path";
import { AgentMemoryStore } from "./store";
import type {
  AgentMemory,
  AgentMemoryConfig,
  AgentMemoryKind,
  AgentMemoryStats,
  GroupMemoryApi,
} from "./types";

const MEMORY_COLLECTION = "agent.memory";
const SESSION_COLLECTION = "agent.session";
const HALF_LIFE_MS = 30 * 24 * 60 * 60_000;

const KINDS = new Set<AgentMemoryKind>([
  "fact",
  "preference",
  "project",
  "decision",
  "person",
  "environment",
  "other",
]);

export interface MemoryRuntimeDeps {
  dataDir: string;
  getConfig(): AgentMemoryConfig;
  getVectors(): VectorServiceApi | undefined;
  /** chat 插件注册的群资料接口；未安装时返回 undefined */
  getGroupMemory(): GroupMemoryApi | undefined;
  logger: Logger;
}

export interface RecallResult {
  source: "memory" | "session" | "group";
  time: number;
  title: string;
  text: string;
  score: number;
  memoryId?: number;
  sessionId?: string;
}

interface CacheEntry {
  scope: string;
  value: string;
  expiresAt: number;
}

function hashText(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function formatDay(timestamp: number): string {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(1, max - 1))}…`;
}

export function normalizeKind(value: unknown): AgentMemoryKind {
  const raw = String(value ?? "").trim().toLowerCase() as AgentMemoryKind;
  return KINDS.has(raw) ? raw : "other";
}

/**
 * agent 的长期记忆：跨会话保留「关于这个人/这台机器/这个项目」的事实，
 * 以及历史会话摘要的语义索引，用于「上次那个事」式回溯。
 *
 * 写入走模型主动调用 memory 工具，压缩历史时顺带抽取；
 * 读取时把命中的记忆拼进 user 消息尾部，不碰 system 提示词（缓存友好）。
 */
export class MemoryRuntime {
  private readonly store: AgentMemoryStore;
  private readonly cache = new Map<string, CacheEntry>();
  private pruneTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: MemoryRuntimeDeps) {
    this.store = new AgentMemoryStore(path.join(deps.dataDir, "memory.db"));
  }

  async init(): Promise<void> {
    await this.ensureCollections();
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), 60 * 60_000);
  }

  private get vectors(): VectorServiceApi | undefined {
    return this.deps.getVectors();
  }

  private async ensureCollections(): Promise<void> {
    const vectors = this.vectors;
    if (!vectors) {
      this.deps.logger.warn(
        "[agent] 未检测到 vector 服务，长期记忆退化为仅关键词（无跨会话语义检索）",
      );
      return;
    }
    try {
      await vectors.ensureCollection(MEMORY_COLLECTION, {
        metadata: { app: "agent", kind: "memory" },
      });
      await vectors.ensureCollection(SESSION_COLLECTION, {
        metadata: { app: "agent", kind: "session" },
      });
    } catch (error) {
      this.deps.logger.warn(`[agent] 初始化记忆向量库失败：${error}`);
    }
  }

  // ---- 写入 ----

  async remember(
    scope: string,
    input: {
      text: string;
      kind?: AgentMemoryKind | string;
      tags?: string[];
      importance?: number;
      sourceSessionId?: string;
      sourceMessageId?: string;
    },
  ): Promise<{ id: number; merged: boolean }> {
    const text = input.text.replace(/\s+/g, " ").trim().slice(0, 600);
    if (!text) throw new Error("记忆内容不能为空");
    const kind = normalizeKind(input.kind);
    const importance = Math.min(5, Math.max(1, Math.round(input.importance ?? 3)));
    const tags = (input.tags ?? []).map((tag) => String(tag).trim()).filter(Boolean).slice(0, 6);

    const existing = await this.findSimilar(scope, text);
    if (existing && existing.similarity >= 0.92) {
      const current = this.store.get(existing.id);
      if (current) {
        this.store.update(current.id!, {
          text: text.length > current.text.length ? text : current.text,
          tags: Array.from(new Set([...tags, ...current.tags])).slice(0, 8),
          importance: Math.max(current.importance, importance),
          kind: current.kind === "other" ? kind : current.kind,
        });
        const updated = this.store.get(current.id!);
        if (updated) await this.syncMemory(updated);
        return { id: current.id!, merged: true };
      }
    }

    const now = Date.now();
    const id = this.store.insert({
      scope,
      kind,
      text,
      tags,
      importance,
      sourceSessionId: input.sourceSessionId,
      sourceMessageId: input.sourceMessageId,
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    const stored = this.store.get(id);
    if (stored) await this.syncMemory(stored);
    const removed = this.store.trimScope(scope, this.deps.getConfig().maxPerUser);
    if (removed.length > 0) await this.dropMemoryDocs(removed);
    this.invalidate(scope);
    return { id, merged: false };
  }

  private async findSimilar(
    scope: string,
    text: string,
  ): Promise<{ id: number; similarity: number } | null> {
    const vectors = this.vectors;
    if (!vectors) return null;
    try {
      const [hit] = await vectors.search({
        collection: MEMORY_COLLECTION,
        query: text,
        topK: 1,
        filter: { eq: { scope } },
      });
      if (!hit) return null;
      const docId = String(hit.docId ?? "");
      if (!docId.startsWith("mem:")) return null;
      return {
        id: Number(docId.slice(4)),
        similarity: Number(hit.denseScore ?? 0),
      };
    } catch {
      return null;
    }
  }

  private async syncMemory(memory: AgentMemory): Promise<void> {
    const vectors = this.vectors;
    if (!vectors || !memory.id) return;
    try {
      await vectors.upsert({
        collection: MEMORY_COLLECTION,
        docId: `mem:${memory.id}`,
        content: `${memory.text}${memory.tags.length ? `（${memory.tags.join("、")}）` : ""}`,
        metadata: {
          scope: memory.scope,
          kind: memory.kind,
          importance: memory.importance,
          ts: memory.updatedAt,
        },
        createdAt: memory.createdAt,
      });
    } catch (error) {
      this.deps.logger.debug(`[agent] 写入记忆向量失败：${error}`);
    }
  }

  private async dropMemoryDocs(ids: number[]): Promise<void> {
    const vectors = this.vectors;
    if (!vectors || ids.length === 0) return;
    try {
      vectors.remove(MEMORY_COLLECTION, ids.map((id) => `mem:${id}`));
    } catch (error) {
      this.deps.logger.debug(`[agent] 删除记忆向量失败：${error}`);
    }
  }

  /** 压缩历史时顺带抽取：不额外调用模型，直接落库 */
  async rememberFromCompaction(
    scope: string,
    sessionId: string,
    candidates: Array<{ kind?: string; text: string; importance?: number }>,
  ): Promise<number> {
    if (!this.deps.getConfig().autoExtract) return 0;
    let written = 0;
    for (const candidate of candidates.slice(0, 8)) {
      const text = String(candidate.text ?? "").trim();
      if (text.length < 6) continue;
      try {
        await this.remember(scope, {
          text,
          kind: candidate.kind,
          importance: candidate.importance,
          sourceSessionId: sessionId,
          tags: ["compaction"],
        });
        written += 1;
      } catch (error) {
        this.deps.logger.debug(`[agent] 压缩记忆落库失败：${error}`);
      }
    }
    if (written > 0) this.invalidate(scope);
    return written;
  }

  /** 会话摘要入索引，支持「上次那件事」式检索 */
  async indexSession(input: {
    scope: string;
    sessionId: string;
    title: string;
    summary: string;
    updatedAt: number;
  }): Promise<void> {
    if (!this.deps.getConfig().indexSessions) return;
    const vectors = this.vectors;
    if (!vectors) return;
    const content = `${input.title || "(未命名会话)"}：${input.summary}`.trim();
    if (content.length < 8) return;
    try {
      await vectors.ensureCollection(SESSION_COLLECTION, {
        metadata: { app: "agent", kind: "session" },
      });
      await vectors.upsert({
        collection: SESSION_COLLECTION,
        docId: `session:${input.sessionId}`,
        content: clip(content, 1200),
        metadata: {
          scope: input.scope,
          sessionId: input.sessionId,
          title: input.title,
          ts: input.updatedAt,
        },
        createdAt: input.updatedAt,
      });
    } catch (error) {
      this.deps.logger.debug(`[agent] 会话摘要入索引失败：${error}`);
    }
  }

  // ---- 读取 ----

  /**
   * 每轮注入块。timeout 时返回空串：记忆不值得拖慢回复。
   */
  async buildContext(scope: string, query: string): Promise<string> {
    const cfg = this.deps.getConfig();
    if (!cfg.enabled || !cfg.injectEnabled || !query.trim()) return "";

    const key = `${scope}|${hashText(query)}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const work = this.collectContext(scope, query, cfg);
    const value = await withTimeout(work, Math.max(50, cfg.injectTimeoutMs), "");
    if (cfg.cacheTtlMs > 0) {
      this.cache.set(key, {
        scope,
        value,
        expiresAt: Date.now() + cfg.cacheTtlMs,
      });
      while (this.cache.size > 256) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    }
    return value;
  }

  private async collectContext(
    scope: string,
    query: string,
    cfg: AgentMemoryConfig,
  ): Promise<string> {
    const hits = await this.search(scope, query, {
      withSessions: cfg.indexSessions,
      limit: Math.max(1, cfg.injectTopK),
    });
    if (hits.length === 0) return "";

    const lines: string[] = [];
    let used = 0;
    for (const hit of hits) {
      const when = formatDay(hit.time);
      const line =
        hit.source === "session"
          ? `- （会话${when ? ` ${when}` : ""}）${hit.title}：${clip(hit.text, 140)}`
          : `- ${when ? `${when} ` : ""}[${hit.title}] ${clip(hit.text, 180)}`;
      if (used + line.length + 1 > cfg.injectMaxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length === 0) return "";
    return [
      "## 你记得的事（可能过时，用之前先核对；只在真的相关时提）",
      ...lines,
    ].join("\n");
  }

  private async search(
    scope: string,
    query: string,
    options: { withSessions: boolean; limit: number },
  ): Promise<RecallResult[]> {
    const vectors = this.vectors;
    const results: RecallResult[] = [];

    if (vectors) {
      try {
        const memoryHits = await vectors.search({
          collection: MEMORY_COLLECTION,
          query,
          topK: options.limit,
          filter: { eq: { scope } },
          recencyHalfLifeMs: HALF_LIFE_MS,
        });
        for (const hit of memoryHits) {
          const docId = String(hit.docId ?? "");
          const memoryId = docId.startsWith("mem:") ? Number(docId.slice(4)) : 0;
          const stored = memoryId > 0 ? this.store.get(memoryId) : null;
          results.push({
            source: "memory",
            time: Number(hit.metadata.ts ?? 0),
            title: stored?.kind ?? String(hit.metadata.kind ?? "other"),
            text: stored?.text ?? hit.content,
            score: Number(hit.denseScore ?? hit.score ?? 0),
            memoryId: memoryId || undefined,
          });
        }
        if (options.withSessions) {
          const sessionHits = await vectors.search({
            collection: SESSION_COLLECTION,
            query,
            topK: Math.max(1, Math.ceil(options.limit / 2)),
            filter: { eq: { scope } },
          });
          for (const hit of sessionHits) {
            const metadata = hit.metadata ?? {};
            results.push({
              source: "session",
              time: Number(metadata.ts ?? 0),
              title: String(metadata.title ?? "会话"),
              text: hit.content,
              sessionId: String(metadata.sessionId ?? "") || undefined,
              score: Number(hit.denseScore ?? hit.score ?? 0) * 0.9,
            });
          }
        }
      } catch (error) {
        this.deps.logger.debug(`[agent] 记忆检索失败：${error}`);
      }
    }

    // 兜底：字面匹配，向量不可用时也能查到
    const keywordHits = this.store.searchText(scope, query.slice(0, 40), options.limit);
    for (const memory of keywordHits) {
      if (results.some((item) => item.memoryId === memory.id)) continue;
      results.push({
        source: "memory",
        time: memory.updatedAt,
        title: memory.kind,
        text: memory.text,
        memoryId: memory.id,
        score: 0.5,
      });
    }

    return results
      .sort((a, b) => b.score - a.score || b.time - a.time)
      .slice(0, options.limit);
  }

  /** 模型主动检索：记忆 / 历史会话 / 群聊资料 */
  async recall(
    scope: string,
    input: { query: string; scope?: "memory" | "sessions" | "group"; group?: string; limit?: number },
  ): Promise<string> {
    const which = input.scope ?? "memory";
    const limit = Math.max(1, Math.min(input.limit ?? 8, 20));
    if (which === "group") {
      const api = this.deps.getGroupMemory();
      if (!api) return "chat 插件未安装或未启用记忆，查不到群聊资料。";
      if (!input.group) {
        const groups = api.listGroups();
        if (groups.length === 0) return "没有任何群聊记录。";
        return `可查的群：\n${groups
          .map((group) => `- ${group.groupName ?? "(未命名)"}（${group.groupId}，${group.items} 条记忆）`)
          .join("\n")}\n请带上群号或群名再查。`;
      }
      const result = await api.recallContext({
        group: input.group,
        query: input.query,
        limit,
      });
      return result || "群聊里没查到相关内容。";
    }

    const hits = await this.search(scope, input.query, {
      withSessions: which === "sessions" ? true : this.deps.getConfig().indexSessions,
      limit,
    });
    if (hits.length === 0) return "";
    return hits
      .map((hit) => {
        const when = formatDay(hit.time);
        if (hit.source === "session") {
          return `[会话 ${when}] ${hit.title}${hit.sessionId ? `（${hit.sessionId}）` : ""}：${clip(hit.text, 240)}`;
        }
        return `[记忆#${hit.memoryId ?? "?"} ${when}]（${hit.title}）${hit.text}`;
      })
      .join("\n");
  }

  list(scope: string, limit = 30): AgentMemory[] {
    return this.store.list(scope, limit);
  }

  async forget(scope: string, id: number): Promise<boolean> {
    const memory = this.store.get(id);
    if (!memory || memory.scope !== scope) return false;
    this.store.remove([id]);
    await this.dropMemoryDocs([id]);
    this.invalidate(scope);
    return true;
  }

  async clear(scope: string): Promise<number> {
    const ids = this.store.clearScope(scope);
    await this.dropMemoryDocs(ids);
    this.invalidate(scope);
    return ids.length;
  }

  status(scope?: string): AgentMemoryStats & { vectorReady: boolean } {
    const vectors = this.vectors;
    return {
      ...this.store.stats(),
      items: this.store.count(scope),
      vectorReady: Boolean(vectors?.status().ready),
    };
  }

  // ---- 维护 ----

  private invalidate(scope?: string): void {
    if (!scope) {
      this.cache.clear();
      return;
    }
    for (const [key, entry] of this.cache) {
      if (entry.scope === scope) this.cache.delete(key);
    }
  }

  private prune(): void {
    try {
      const cfg = this.deps.getConfig();
      const cutoff = Date.now() - Math.max(1, cfg.retentionMonths) * 30 * 24 * 60 * 60_000;
      const removed = this.store.deleteOlderThan(cutoff);
      if (removed.length > 0) {
        void this.dropMemoryDocs(removed);
        this.deps.logger.info(
          `[agent] 清理过期记忆 ${removed.length} 条（保留 ${cfg.retentionMonths} 个月）`,
        );
      }
    } catch (error) {
      this.deps.logger.warn(`[agent] 记忆清理失败：${error}`);
    }
  }

  dispose(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.cache.clear();
    this.store.close();
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    promise
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      });
  });
}

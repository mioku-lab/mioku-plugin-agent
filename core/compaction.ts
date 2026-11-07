import type { AgentHost } from "../types";
import { WORKING_MAX_TOKENS } from "./model";
import { compactionThresholdTokens } from "../configs/context-window";

export function estimateTokens(text: string): number {
  const normalized = String(text ?? "").trim();
  if (!normalized) return 0;
  const cjkChars =
    normalized.match(/[\u3400-\u9fff\u3040-\u30ff]/g)?.length || 0;
  const latinWords = normalized.match(/[A-Za-z0-9_]+/g)?.length || 0;
  const symbols = Math.max(0, normalized.length - cjkChars);
  return Math.max(
    1,
    Math.ceil(cjkChars * 0.6 + latinWords * 1.3 + symbols / 6),
  );
}

export function estimateHistoryTokens(
  messages: Array<{ content: string }>,
): number {
  return messages.reduce(
    (sum, message) => sum + estimateTokens(message.content),
    0,
  );
}

function transcript(
  messages: Array<{ role: string; content: string }>,
): string {
  return messages
    .map((message) => {
      const speaker =
        message.role === "user"
          ? "USER"
          : message.role === "assistant"
            ? "AGENT"
            : "SYSTEM";
      return `${speaker}: ${message.content}`;
    })
    .join("\n\n");
}

interface MemoryCandidate {
  kind?: string;
  text: string;
  importance?: number;
}

export function splitSummary(raw: string): {
  summary: string;
  memories: MemoryCandidate[];
} {
  const marker = /(^|\n)MEMORIES:\s*/;
  const matched = marker.exec(raw);
  if (!matched) return { summary: raw.trim(), memories: [] };
  const index = matched.index + matched[1].length;
  const summary = raw.slice(0, index).trim();
  const payload = raw.slice(index + matched[0].length - matched[1].length);
  const candidates: MemoryCandidate[] = [];
  try {
    const start = payload.indexOf("[");
    const end = payload.lastIndexOf("]");
    if (start >= 0 && end > start) {
      const parsed = JSON.parse(payload.slice(start, end + 1));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const text = String(
            (item as Record<string, unknown>).text ?? "",
          ).trim();
          if (text.length < 6) continue;
          candidates.push({
            text,
            kind: String((item as Record<string, unknown>).kind ?? "fact"),
            importance: Number(
              (item as Record<string, unknown>).importance ?? 3,
            ),
          });
        }
      }
    }
  } catch {
    // 解析失败就当没有候选，摘要照常保存
  }
  return { summary: summary || raw.trim(), memories: candidates.slice(0, 8) };
}

export interface CompactionResult {
  compacted: boolean;
  reason: string;
  freedTokens: number;
}

export async function maybeCompact(
  host: AgentHost,
  userId: string,
  options: { force?: boolean } = {},
): Promise<CompactionResult> {
  const settings = host.getSettings();
  const compaction = settings.compaction;
  if (!compaction.enabled && !options.force) {
    return { compacted: false, reason: "compaction disabled", freedTokens: 0 };
  }
  const thresholdTokens = compactionThresholdTokens(settings.maxContextTokens);

  const session = host.sessions.get(userId);
  const messages = host.db.getMessagesAfter(
    session.sessionId,
    session.summaryUpTo,
  );
  if (messages.length <= compaction.keepRecentMessages) {
    return {
      compacted: false,
      reason: `only ${messages.length} message(s), need more than ${compaction.keepRecentMessages}`,
      freedTokens: 0,
    };
  }

  const older = messages.slice(
    0,
    messages.length - compaction.keepRecentMessages,
  );
  const olderTokens = estimateHistoryTokens(older);
  if (!options.force && olderTokens < thresholdTokens) {
    return {
      compacted: false,
      reason: `~${olderTokens} tokens below threshold ${thresholdTokens}`,
      freedTokens: 0,
    };
  }

  const resolved = host.resolveModel();
  const worker = resolved?.working ?? resolved?.instance;
  if (!worker) {
    return { compacted: false, reason: "no model available", freedTokens: 0 };
  }

  const previousSummary = session.summary
    ? `Previous summary:\n${session.summary}\n\n`
    : "";
  const memoryEnabled =
    host.memory && host.getMemory().enabled && host.getMemory().autoExtract;
  const memoryInstruction = memoryEnabled
    ? `

After the summary, add one final line starting with "MEMORIES:" followed by a JSON array of durable facts worth remembering across sessions (user preferences, environment/tooling, project conventions, decisions with their reasons, important people). Each item is {"kind":"fact|preference|project|decision|person|environment","text":"one complete specific sentence with concrete names/paths/versions/numbers","importance":1-5}. Only long-lived facts — never one-off task details. At most 5 items. Emit MEMORIES: [] when nothing qualifies.`
    : "";
  const prompt = `${previousSummary}Conversation to summarize:\n\n${transcript(older)}\n\nWrite an updated running summary in English for an AI agent's long-term context. Keep: the user's requests and goals, key facts learned (files, paths, decisions, outcomes), open tasks and unresolved questions. Be factual and compact. Output only the summary text.${memoryInstruction}`;

  try {
    const response = await worker.complete({
      model: resolved?.workingModel || resolved?.model || "",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.3,
      max_tokens: WORKING_MAX_TOKENS,
    });
    const raw = response.content?.trim();
    if (!raw) {
      return {
        compacted: false,
        reason: "empty summary from model",
        freedTokens: 0,
      };
    }
    const { summary, memories } = splitSummary(raw);
    host.db.setSummary(session.sessionId, summary, older[older.length - 1].id);
    host.logger.info(
      `[agent] compacted ${older.length} messages for user ${userId} (freed ~${olderTokens} tokens)`,
    );

    // 顺带抽取：同一次模型调用里已经产出了长期记忆候选，不再单独发请求
    if (host.memory && host.getMemory().enabled) {
      if (memories.length > 0) {
        const written = await host.memory
          .rememberFromCompaction(userId, session.sessionId, memories)
          .catch(() => 0);
        if (written > 0) {
          host.logger.info(`[agent] compaction 顺带写入 ${written} 条长期记忆`);
        }
      }
      const next = host.sessions.get(userId);
      await host.memory
        .indexSession({
          scope: userId,
          sessionId: session.sessionId,
          title: next.title,
          summary,
          updatedAt: Date.now(),
        })
        .catch(() => {});
    }

    return {
      compacted: true,
      reason: `${older.length} messages condensed`,
      freedTokens: olderTokens,
    };
  } catch (err) {
    host.logger.warn(`[agent] compaction failed: ${err}`);
    return {
      compacted: false,
      reason: `compaction failed: ${err}`,
      freedTokens: 0,
    };
  }
}

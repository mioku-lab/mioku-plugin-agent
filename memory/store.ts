import { Database } from "bun:sqlite";
import type { AgentMemory, AgentMemoryKind, AgentMemoryStats } from "./types";

interface MemoryRow {
  id: number;
  scope: string;
  kind: string;
  text: string;
  tags: string;
  importance: number;
  source_session_id: string | null;
  source_message_id: string | null;
  active: number;
  created_at: number;
  updated_at: number;
}

function parseList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function toMemory(row: MemoryRow): AgentMemory {
  return {
    id: row.id,
    scope: row.scope,
    kind: (row.kind || "other") as AgentMemoryKind,
    text: row.text,
    tags: parseList(row.tags),
    importance: row.importance,
    sourceSessionId: row.source_session_id ?? undefined,
    sourceMessageId: row.source_message_id ?? undefined,
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 长期记忆库：独立于会话数据，删会话不会丢记忆，清记忆也不碰会话。
 */
export class AgentMemoryStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS memories (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        scope             TEXT NOT NULL,
        kind              TEXT NOT NULL DEFAULT 'other',
        text              TEXT NOT NULL,
        tags              TEXT NOT NULL DEFAULT '[]',
        importance        INTEGER NOT NULL DEFAULT 3,
        source_session_id TEXT,
        source_message_id TEXT,
        active            INTEGER NOT NULL DEFAULT 1,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope
        ON memories(scope, active, updated_at DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  insert(memory: AgentMemory): number {
    const result = this.db
      .query(
        `INSERT INTO memories (
           scope, kind, text, tags, importance,
           source_session_id, source_message_id, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        memory.scope,
        memory.kind,
        memory.text,
        JSON.stringify(memory.tags),
        memory.importance,
        memory.sourceSessionId ?? null,
        memory.sourceMessageId ?? null,
        memory.createdAt,
        memory.updatedAt,
      );
    return Number(result.lastInsertRowid);
  }

  update(
    id: number,
    patch: Partial<Pick<AgentMemory, "text" | "tags" | "importance" | "kind">>,
  ): void {
    const sets: string[] = [];
    const params: Array<string | number> = [];
    if (patch.text !== undefined) {
      sets.push("text = ?");
      params.push(patch.text);
    }
    if (patch.tags !== undefined) {
      sets.push("tags = ?");
      params.push(JSON.stringify(patch.tags));
    }
    if (patch.importance !== undefined) {
      sets.push("importance = ?");
      params.push(patch.importance);
    }
    if (patch.kind !== undefined) {
      sets.push("kind = ?");
      params.push(patch.kind);
    }
    if (sets.length === 0) return;
    sets.push("updated_at = ?");
    params.push(Date.now(), id);
    this.db.query(`UPDATE memories SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  }

  get(id: number): AgentMemory | null {
    const row = this.db
      .query("SELECT * FROM memories WHERE id = ?")
      .get(id) as MemoryRow | null;
    return row ? toMemory(row) : null;
  }

  list(scope: string, limit = 50): AgentMemory[] {
    const rows = this.db
      .query(
        `SELECT * FROM memories WHERE scope = ? AND active = 1
         ORDER BY importance DESC, updated_at DESC LIMIT ?`,
      )
      .all(scope, Math.max(1, Math.min(limit, 500))) as MemoryRow[];
    return rows.map(toMemory);
  }

  searchText(scope: string, keyword: string, limit = 20): AgentMemory[] {
    const rows = this.db
      .query(
        `SELECT * FROM memories WHERE scope = ? AND active = 1 AND text LIKE ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(scope, `%${keyword}%`, Math.max(1, Math.min(limit, 200))) as MemoryRow[];
    return rows.map(toMemory);
  }

  count(scope?: string): number {
    const row = scope
      ? (this.db
          .query("SELECT COUNT(*) AS n FROM memories WHERE scope = ? AND active = 1")
          .get(scope) as { n: number } | null)
      : (this.db
          .query("SELECT COUNT(*) AS n FROM memories WHERE active = 1")
          .get() as { n: number } | null);
    return Number(row?.n ?? 0);
  }

  remove(ids: number[]): number[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    this.db.query(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...ids);
    return ids;
  }

  deleteOlderThan(timestamp: number): number[] {
    const rows = this.db
      .query("SELECT id FROM memories WHERE updated_at < ?")
      .all(timestamp) as Array<{ id: number }>;
    const ids = rows.map((row) => row.id);
    if (ids.length > 0) {
      this.db.query("DELETE FROM memories WHERE updated_at < ?").run(timestamp);
    }
    return ids;
  }

  /** 超出上限时按「重要性低、时间旧」淘汰 */
  trimScope(scope: string, max: number): number[] {
    if (max <= 0) return [];
    const total = this.count(scope);
    if (total <= max) return [];
    const rows = this.db
      .query(
        `SELECT id FROM memories WHERE scope = ? AND active = 1
         ORDER BY importance ASC, updated_at ASC, id ASC LIMIT ${total - max}`,
      )
      .all(scope) as Array<{ id: number }>;
    return this.remove(rows.map((row) => row.id));
  }

  clearScope(scope: string): number[] {
    const rows = this.db
      .query("SELECT id FROM memories WHERE scope = ?")
      .all(scope) as Array<{ id: number }>;
    const ids = rows.map((row) => row.id);
    this.db.query("DELETE FROM memories WHERE scope = ?").run(scope);
    return ids;
  }

  stats(): AgentMemoryStats {
    const items = this.count();
    const last = this.db
      .query("SELECT MAX(updated_at) AS t FROM memories")
      .get() as { t: number | null } | null;
    return { items, lastAt: Number(last?.t ?? 0) };
  }
}

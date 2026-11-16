import type { AgentPermissionLevel } from "../types";

const RECENT_COMMAND_LIMIT = 10;
const RECENT_TOOL_LIMIT = 8;

export type TurnStatus = "ok" | "error" | "stopped";

export interface RunningCommandSnapshot {
  id: number;
  command: string;
  purpose: string;
  cwd: string;
  startedAt: number;
  elapsedMs: number;
  pid?: number;
}

export interface RecentCommandSnapshot {
  id: number;
  command: string;
  purpose: string;
  cwd: string;
  startedAt: number;
  durationMs: number;
  finishedAt: number;
  ok: boolean;
  exitCode: number | null;
  note?: string;
  pid?: number;
}

export interface ToolSnapshot {
  name: string;
  detail?: string;
  elapsedMs: number;
}

export interface LastTurnSnapshot {
  sessionId: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  status: TurnStatus;
  iterations: number;
  toolCalls: number;
  operations: number;
}

export interface TurnSnapshot {
  sessionId: string;
  model: string;
  level: AgentPermissionLevel;
  startedAt: number;
  elapsedMs: number;
  iterations: number;
  toolCalls: number;
  operations: number;
  current?: ToolSnapshot;
  recentTools: Array<{ name: string; ok: boolean; durationMs: number }>;
}

export interface RuntimeSnapshot {
  turn?: TurnSnapshot;
  runningCommands: RunningCommandSnapshot[];
  recentCommands: RecentCommandSnapshot[];
  lastTurn?: LastTurnSnapshot;
}

interface TurnState {
  sessionId: string;
  model: string;
  level: AgentPermissionLevel;
  startedAt: number;
  iterations: number;
  toolCalls: number;
  operations: number;
  current?: { name: string; detail?: string; startedAt: number };
  recentTools: Array<{ name: string; ok: boolean; durationMs: number }>;
}

interface CommandEntry {
  id: number;
  command: string;
  purpose: string;
  cwd: string;
  startedAt: number;
  pid?: number;
}

interface UserState {
  turn?: TurnState;
  commands: Map<number, CommandEntry>;
  recentCommands: RecentCommandSnapshot[];
  lastTurn?: LastTurnSnapshot;
}

export interface TurnRuntime {
  beginTool(name: string, detail?: string): void;
  endTool(name: string, ok: boolean, durationMs: number): void;
  setOperations(count: number): void;
  end(status: TurnStatus, counters?: { iterations?: number }): void;
}

export interface CommandRuntime {
  setPid(pid: number | undefined): void;
  finish(result: {
    exitCode: number | null;
    timedOut: boolean;
    error?: string;
    note?: string;
  }): void;
}

const states = new Map<string, UserState>();
let commandSeq = 0;

function stateOf(scope: string): UserState {
  let state = states.get(scope);
  if (!state) {
    state = { commands: new Map(), recentCommands: [] };
    states.set(scope, state);
  }
  return state;
}

export function beginTurn(
  scope: string,
  info: { sessionId: string; model: string; level: AgentPermissionLevel },
): TurnRuntime {
  const state = stateOf(scope);
  state.turn = {
    ...info,
    startedAt: Date.now(),
    iterations: 0,
    toolCalls: 0,
    operations: 0,
    recentTools: [],
  };
  state.commands.clear();

  return {
    beginTool(name, detail) {
      const turn = state.turn;
      if (!turn) return;
      turn.current = { name, detail, startedAt: Date.now() };
    },
    endTool(name, ok, durationMs) {
      const turn = state.turn;
      if (!turn) return;
      if (turn.current?.name === name) turn.current = undefined;
      turn.toolCalls += 1;
      turn.recentTools.push({ name, ok, durationMs });
      if (turn.recentTools.length > RECENT_TOOL_LIMIT) {
        turn.recentTools.splice(0, turn.recentTools.length - RECENT_TOOL_LIMIT);
      }
    },
    setOperations(count) {
      const turn = state.turn;
      if (turn) turn.operations = count;
    },
    end(status, counters) {
      const turn = state.turn;
      if (!turn) return;
      const endedAt = Date.now();
      if (counters?.iterations !== undefined) {
        turn.iterations = counters.iterations;
      }
      state.lastTurn = {
        sessionId: turn.sessionId,
        startedAt: turn.startedAt,
        endedAt,
        durationMs: endedAt - turn.startedAt,
        status,
        iterations: turn.iterations,
        toolCalls: turn.toolCalls,
        operations: turn.operations,
      };
      state.turn = undefined;
      state.commands.clear();
    },
  };
}

export function beginCommand(
  scope: string,
  info: { command: string; purpose: string; cwd: string },
): CommandRuntime {
  const state = stateOf(scope);
  const entry: CommandEntry = {
    id: ++commandSeq,
    command: info.command,
    purpose: info.purpose,
    cwd: info.cwd,
    startedAt: Date.now(),
  };
  state.commands.set(entry.id, entry);
  let finished = false;

  return {
    setPid(pid) {
      entry.pid = pid;
    },
    finish(result) {
      if (finished) return;
      finished = true;
      state.commands.delete(entry.id);
      const finishedAt = Date.now();
      state.recentCommands.unshift({
        ...entry,
        durationMs: finishedAt - entry.startedAt,
        finishedAt,
        ok: result.exitCode === 0 && !result.timedOut && !result.error,
        exitCode: result.exitCode,
        note: result.error
          ? String(result.error)
          : result.timedOut
            ? "超时"
            : result.note,
      });
      if (state.recentCommands.length > RECENT_COMMAND_LIMIT) {
        state.recentCommands.length = RECENT_COMMAND_LIMIT;
      }
    },
  };
}

export function snapshotRuntime(
  scope: string,
  now = Date.now(),
): RuntimeSnapshot {
  const state = states.get(scope);
  if (!state) return { runningCommands: [], recentCommands: [] };
  const turn = state.turn;
  return {
    ...(turn
      ? {
          turn: {
            sessionId: turn.sessionId,
            model: turn.model,
            level: turn.level,
            startedAt: turn.startedAt,
            elapsedMs: now - turn.startedAt,
            iterations: turn.iterations,
            toolCalls: turn.toolCalls,
            operations: turn.operations,
            ...(turn.current
              ? {
                  current: {
                    name: turn.current.name,
                    detail: turn.current.detail,
                    elapsedMs: now - turn.current.startedAt,
                  },
                }
              : {}),
            recentTools: turn.recentTools.map((tool) => ({ ...tool })),
          },
        }
      : {}),
    runningCommands: [...state.commands.values()].map((entry) => ({
      ...entry,
      elapsedMs: now - entry.startedAt,
    })),
    recentCommands: state.recentCommands.map((entry) => ({ ...entry })),
    ...(state.lastTurn ? { lastTurn: { ...state.lastTurn } } : {}),
  };
}

export function disposeRuntimeStatus(): void {
  states.clear();
}

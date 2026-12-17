import type {
  AIUsageRecordSummary,
  Bot,
  ForwardSendNode,
  MessageEvent,
  MiokuContext,
} from "mioku";
import type { AgentHost } from "../types";
import type { AgentSessionRow } from "../db";
import type { PendingApproval } from "../tools/approval";
import {
  snapshotRuntime,
  type RecentCommandSnapshot,
  type RunningCommandSnapshot,
  type RuntimeSnapshot,
  type TurnSnapshot,
} from "../core/runtime-status";
import { sendForwardWithFallback } from "../core/forward";
import { formatClock, formatDuration } from "../core/format";
import { identityOf } from "../core/identity";
import { reply, requireUser } from "./shared";

const MAX_RECENT_COMMANDS = 5;

function buildUsageLines(host: AgentHost, sessionId: string): string[] {
  const records: AIUsageRecordSummary[] =
    host.aiService.getUsageRecords?.({ sessionId, limit: 200 }) ?? [];
  if (records.length === 0) {
    return ["- Token：本会话暂无请求记录"];
  }
  const okRecords = records.filter((record) => record.success);
  if (okRecords.length === 0) {
    return ["- Token：本会话暂无成功请求"];
  }
  const totalInput = okRecords.reduce(
    (sum, record) => sum + record.inputTokens,
    0,
  );
  const totalOutput = okRecords.reduce(
    (sum, record) => sum + record.outputTokens,
    0,
  );
  const totalDuration = okRecords.reduce(
    (sum, record) => sum + record.durationMs,
    0,
  );
  const last = okRecords[0];
  const lastSpeed =
    last.durationMs > 0 ? (last.outputTokens / last.durationMs) * 1000 : 0;
  const avgSpeed = totalDuration > 0 ? (totalOutput / totalDuration) * 1000 : 0;

  const lines = [
    `- Token 速度：上次 ~${lastSpeed.toFixed(1)} tok/s / 平均 ~${avgSpeed.toFixed(1)} tok/s（${okRecords.length} 次请求）`,
    `- 会话 Token：累计 ~${(totalInput + totalOutput).toLocaleString()}（输入 ~${totalInput.toLocaleString()} / 输出 ~${totalOutput.toLocaleString()}）`,
  ];

  const resolved = host.resolveModel();
  if (resolved && resolved.contextWindow > 0) {
    const contextTokens = last.inputTokens + last.outputTokens;
    const percent = ((contextTokens / resolved.contextWindow) * 100).toFixed(1);
    lines.push(
      `- 上下文占用：~${contextTokens.toLocaleString()} / ${resolved.contextWindow.toLocaleString()} tokens（${percent}%，按最近一次请求）`,
    );
  }
  return lines;
}

function overviewText(options: {
  host: AgentHost;
  scope: string;
  session: AgentSessionRow;
  messageCount: number;
  contextCount: number;
  emotion: string | null;
  pending: number;
  pluginEnabled: boolean;
  pluginAvailable: number;
  pluginLoaded: string[];
}): string {
  const { host, session } = options;
  const base = host.getBase();
  const resolved = host.resolveModel();
  const stats = host.db.getRunStats(options.scope);
  const pluginLine = !options.pluginEnabled
    ? "已关闭"
    : options.pluginAvailable > 0
      ? `${options.pluginAvailable} 个可用${
          options.pluginLoaded.length > 0
            ? `（已加载：${options.pluginLoaded.join("、")}）`
            : ""
        }`
      : "无";
  return [
    `会话：${session.sessionId}${session.title ? `「${session.title}」` : ""}`,
    `- 消息：${options.messageCount} 条（摘要后 ${options.contextCount} 条在上下文${session.summary ? "，含摘要" : ""}）`,
    `- 权限级别：${base.permissionLevel}`,
    `- 工作区：${host.workspaceRoot(options.scope)}`,
    `- 模型：${resolved ? resolved.model : "(未配置)"}${
      resolved?.isMultimodal ? "（支持视觉）" : ""
    }`,
    `- 情绪：${options.emotion ?? "无"}`,
    ...buildUsageLines(host, session.sessionId),
    `- 历史运行：${stats.runs} 次 / 工具调用 ${stats.toolCalls} 次`,
    `- 待审批：${options.pending} 条`,
    `- 目标：${session.goal ? session.goal.slice(0, 80) : "无"}`,
    `- 计划：${
      session.plan.length > 0
        ? `${session.plan.filter((item) => item.status === "completed").length}/${session.plan.length} 完成`
        : "无"
    }`,
    `- 插件能力：${pluginLine}`,
  ].join("\n");
}

function runtimeText(
  turn: TurnSnapshot | undefined,
  snapshot: RuntimeSnapshot,
  sessionId: string,
): string {
  const lines: string[] = [];
  if (turn) {
    lines.push(`运行状态：运行中（已 ${formatDuration(turn.elapsedMs)}）`);
    lines.push(`- 会话：${turn.sessionId}`);
    lines.push(`- 模型：${turn.model} / 权限：${turn.level}`);
    lines.push(`- 工具调用：${turn.toolCalls} 次`);
    if (turn.current) {
      const detail = turn.current.detail
        ? ` — ${turn.current.detail.slice(0, 160)}`
        : "";
      lines.push(
        `- 当前工具：${turn.current.name}${detail}（${formatDuration(turn.current.elapsedMs)}）`,
      );
    }
    if (turn.recentTools.length > 0) {
      lines.push(
        `- 最近工具：${turn.recentTools
          .slice(-3)
          .map((tool) => `${tool.name}${tool.ok ? "" : "(失败)"}`)
          .join("、")}`,
      );
    }
    lines.push(`- 运行中命令：${snapshot.runningCommands.length} 个`);
  } else {
    lines.push("运行状态：空闲");
    const last =
      snapshot.lastTurn?.sessionId === sessionId
        ? snapshot.lastTurn
        : undefined;
    if (last) {
      const label =
        last.status === "ok"
          ? "成功"
          : last.status === "stopped"
            ? "已停止"
            : "失败";
      lines.push(
        `- 最近一轮：${label}，耗时 ${formatDuration(last.durationMs)}，工具 ${last.toolCalls} 次，操作 ${last.operations} 项（${formatClock(new Date(last.startedAt))}）`,
      );
    }
  }

  return lines.join("\n");
}

function runningCommandText(
  command: RunningCommandSnapshot,
  index: number,
): string {
  return [
    `[命令 ${index + 1}] 运行中 ${formatDuration(command.elapsedMs)}`,
    `$ ${command.command}`,
    `用途：${command.purpose}`,
    `目录：${command.cwd}`,
    ...(command.pid ? [`PID：${command.pid}`] : []),
  ].join("\n");
}

function approvalText(item: PendingApproval, now: number): string {
  return [
    `[待审批] ${item.kind === "mcp" ? "MCP" : "命令"} · 已等待 ${formatDuration(now - item.createdAt)}`,
    item.target,
    `用途：${item.purpose}`,
    `风险：${item.reason}`,
  ].join("\n");
}

function recentCommandsText(commands: RecentCommandSnapshot[]): string {
  const lines = ["[最近命令]"];
  for (const command of commands) {
    lines.push(
      `${command.ok ? "✓" : "✗"} ${formatDuration(command.durationMs)} · ${formatClock(new Date(command.finishedAt))}`,
    );
    lines.push(`$ ${command.command}`);
    lines.push(`用途：${command.purpose}`);
    if (command.note) lines.push(`备注：${command.note}`);
  }
  return lines.join("\n");
}

function forwardNode(
  ctx: MiokuContext,
  event: MessageEvent,
  bot: Bot | undefined,
  text: string,
): ForwardSendNode {
  const selfId = String(event.self_id || bot?.bot_id || event.user_id || "");
  return {
    user_id: selfId,
    nickname: bot?.nickname ?? "Agent",
    content: [ctx.segment.text(text)],
  };
}

async function sendStatus(
  host: AgentHost,
  event: MessageEvent,
  sections: string[],
  title: string,
  running: boolean,
  runningCommands: number,
  pending: number,
): Promise<void> {
  const bot = event.bot ?? host.ctx.pickBot(event.self_id);
  if (!bot) {
    await reply(event, sections.join("\n\n"));
    return;
  }
  const target =
    event.message_type === "group" && event.group_id
      ? { type: "group" as const, group_id: event.group_id }
      : {
          type: "private" as const,
          user_id: String(event.user_id ?? identityOf(event).userId),
        };
  const summary = `待审批 ${pending} · 运行中命令 ${runningCommands}`;
  const delivery = await sendForwardWithFallback({
    ctx: host.ctx,
    bot,
    target,
    nodes: sections.map((text) => forwardNode(host.ctx, event, bot, text)),
    display: {
      source: "Agent 状态",
      news: [
        { text: running ? "运行中" : "空闲" },
        { text: `命令 ${runningCommands}` },
      ],
      summary,
    },
    fallback: [
      host.ctx.segment.text(`Agent 状态 · ${summary}`),
      ...sections.map((text) => host.ctx.segment.text(text)),
    ],
    label: title,
  });
  if (delivery === "failed") {
    await reply(event, sections.join("\n\n"));
  }
}

export function registerStatusCommand(host: AgentHost): void {
  host.ctx.command({
    name: "agent-status",
    match: /^\.?agent\s+status$/i,
    prefixes: false,
    permission: "master",
    description: "查看 agent 会话、运行中的命令与 token 用量",
    handler: async ({ event }) => {
      const userId = await requireUser(event);
      if (!userId) return;
      const identity = identityOf(event);
      const session = host.sessions.get(userId);
      const shared = await host.getChatShared();
      const history = host.sessions.history(session);
      const messageCount = host.db.countMessages(session.sessionId);
      const emotion = shared.emotion
        ? host.emotions.getCurrent(session.emotion, shared.emotion)
        : null;
      const role = host.role(identity.userId);
      const pluginsEnabled = host.getSettings().plugins.enabled;
      const pluginSkills = pluginsEnabled
        ? host.pluginRuntime.available(role)
        : [];
      const pluginLoaded = host.pluginRuntime.loadedNames(userId);
      const snapshot = snapshotRuntime(userId);
      const pending = host.approvals.listByUser(userId);
      const now = Date.now();

      const sections = [
        overviewText({
          host,
          scope: userId,
          session,
          messageCount,
          contextCount: history.length,
          emotion,
          pending: pending.length,
          pluginEnabled: pluginsEnabled,
          pluginAvailable: pluginSkills.length,
          pluginLoaded,
        }),
        runtimeText(snapshot.turn, snapshot, session.sessionId),
      ];
      for (const [index, command] of snapshot.runningCommands.entries()) {
        sections.push(runningCommandText(command, index));
      }
      for (const item of pending.slice(0, 5)) {
        sections.push(approvalText(item, now));
      }
      if (pending.length > 5) {
        sections.push(`[待审批] 另有 ${pending.length - 5} 条未列出`);
      }
      const recent = snapshot.recentCommands.slice(0, MAX_RECENT_COMMANDS);
      if (recent.length > 0) sections.push(recentCommandsText(recent));

      await sendStatus(
        host,
        event,
        sections,
        "agent 状态",
        Boolean(snapshot.turn),
        snapshot.runningCommands.length,
        pending.length,
      );
    },
  });
}

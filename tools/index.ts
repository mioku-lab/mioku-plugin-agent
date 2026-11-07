import type { AITool, Bot, SessionToolDefinition } from "mioku";
import { getService, TOOL_RESULT_FOLLOWUP_KEY } from "mioku";
import { McpService } from "mioku-service-mcp";
import type { McpServerStatus, McpToolInfo } from "mioku-service-mcp";
import type { AgentHost } from "../types";
import type { TurnActivity } from "../core/activity";
import type { BashReporter } from "./bash";
import type { FsToolDeps } from "./fs";
import {
  createEditTool,
  createGlobTool,
  createGrepTool,
  createReadTool,
  createWriteTool,
} from "./fs";
import { createBashTool } from "./bash";
import { createSendFileTool, createSendImageTool } from "./deliver";
import { createViewImageTool } from "./view-image";
import { createWebFetchTool, createWebSearchTool } from "./web";
import { createTodoTool } from "./todo";
import { createSkillTool } from "./skill";
import { createMemoryTools } from "./memory";
import {
  isAutoReviewMode,
  isQuietMode,
  normalizePermissionLevel,
  type FsPolicy,
} from "./perm";
import { describeImageFile } from "../core/media";
import { assessCommandRisk } from "../core/risk";
import {
  buildMcpTools,
  mcpImageDir,
  MCP_CALL_TOOL,
  type BuiltMcpTools,
  type McpApprovalNotice,
} from "./mcp";

export interface TurnToolOptions {
  /** 会话/工作区隔离键(适配器 + 平台用户 id) */
  userId: string;
  /** 平台原始用户 id,用于发送消息 */
  sendUserId: string;
  bot: Bot | undefined;
  runId: number;
  reporter: BashReporter;
  activity: TurnActivity;
  /** 非多模态模型下把图片交给视觉模型转描述 */
  describeImages?: (urls: string[]) => Promise<string>;
}

export interface TurnTools {
  tools: SessionToolDefinition[];
  webSearchState: { count: number };
  /** 没进工具表的 MCP 工具，交给系统提示词目录 */
  mcpCatalog: McpToolInfo[];
  /** 本回合连上的 MCP 服务器 */
  mcpServers: McpServerStatus[];
  mcpHasCallTool: boolean;
}

function isToolError(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const record = result as Record<string, unknown>;
  return Boolean(record.error) || record.success === false;
}

/** 记录体积时剔除多模态附件，避免对着几 MB 的 data URL 做序列化 */
function resultSize(result: unknown): number {
  if (!result || typeof result !== "object") {
    return JSON.stringify(result ?? {}).length;
  }
  const { [TOOL_RESULT_FOLLOWUP_KEY]: _followup, ...visible } = result as Record<
    string,
    unknown
  >;
  return JSON.stringify(visible).length;
}

function wrapTool(
  tool: AITool,
  host: AgentHost,
  runId: number,
  activity: TurnActivity,
): AITool {
  const recording = host.getSettings().dataCollection.enabled && runId > 0;
  const tracking = tool.name !== "bash";
  if (!recording && !tracking) return tool;
  return {
    ...tool,
    handler: async (args) => {
      const startedAt = Date.now();
      try {
        const result = await tool.handler(args);
        if (recording) {
          host.db.recordToolCall(
            runId,
            tool.name,
            args,
            resultSize(result),
            Date.now() - startedAt,
            !isToolError(result),
          );
        }
        if (tracking) {
          activity.recordTool(
            tool.name,
            args ?? {},
            result,
            Date.now() - startedAt,
          );
        }
        return result;
      } catch (err) {
        if (recording) {
          host.db.recordToolCall(
            runId,
            tool.name,
            args,
            0,
            Date.now() - startedAt,
            false,
            String(err),
          );
        }
        if (tracking) {
          activity.recordTool(
            tool.name,
            args ?? {},
            { error: String(err) },
            Date.now() - startedAt,
          );
        }
        throw err;
      }
    },
  };
}

export function buildTurnTools(
  host: AgentHost,
  options: TurnToolOptions,
): TurnTools {
  const base = host.getBase();
  const settings = host.getSettings();
  const policy: FsPolicy = {
    level: normalizePermissionLevel(base.permissionLevel),
    workspaceRoot: host.workspaceRoot(options.userId),
  };
  const webSearchState = { count: 0 };
  const resolved = host.resolveModel();

  const fsDeps: FsToolDeps = { policy };

  const tools: AITool[] = [
    createReadTool(fsDeps),
    createGlobTool(fsDeps),
    createGrepTool(fsDeps),
    createSendFileTool({
      ctx: host.ctx,
      bot: options.bot,
      userId: options.sendUserId,
      policy,
    }),
    createSendImageTool({
      ctx: host.ctx,
      bot: options.bot,
      userId: options.sendUserId,
      policy,
    }),
  ];

  if (policy.level !== "read-only") {
    tools.push(createWriteTool(fsDeps), createEditTool(fsDeps));
  }
  if (resolved?.isMultimodal || resolved?.vision) {
    tools.push(
      createViewImageTool({
        policy,
        describeImage:
          !resolved.isMultimodal && resolved.vision
            ? (file: string) => describeImageFile(host, file)
            : undefined,
      }),
    );
  }
  if (settings.bash.enabled) {
    tools.push(
      createBashTool({
        userId: options.userId,
        policy,
        config: settings.bash,
        approvals: host.approvals,
        reporter: options.reporter,
        assessRisk: isAutoReviewMode(policy.level)
          ? (command, purpose) => assessCommandRisk(host, command, purpose)
          : undefined,
      }),
    );
  }
  if (settings.webSearch.enabled) {
    const searchTool = createWebSearchTool({
      settings,
      onSearch: () => {
        webSearchState.count += 1;
      },
    });
    tools.push(searchTool);
  }
  if (settings.webFetch.enabled) {
    tools.push(createWebFetchTool({ settings }));
  }
  tools.push(
    createTodoTool({
      host,
      userId: options.userId,
      sendUserId: options.sendUserId,
      bot: options.bot,
      quiet: isQuietMode(policy.level),
    }),
  );
  if (settings.skills.enabled) {
    tools.push(
      createSkillTool({ runtime: host.skills, scope: options.userId }),
    );
  }

  const mcp = buildMcpSection(host, options, policy, resolved?.isMultimodal === true);
  tools.push(...mcp.tools);

  // 长期记忆工具：由 memory 运行时自己判断开关，没装就不出现
  tools.push(
    ...createMemoryTools(
      host,
      options.userId,
      host.sessions.sessionId(options.userId),
    ),
  );

  return {
    tools: tools.map((tool) => ({
      name: tool.name,
      tool: wrapTool(tool, host, options.runId, options.activity),
    })),
    webSearchState,
    mcpCatalog: mcp.catalogOnly,
    mcpServers: mcp.servers,
    mcpHasCallTool: mcp.tools.some((tool) => tool.name === MCP_CALL_TOOL),
  };
}

/** MCP 工具注入；服务缺失、关闭或没有连上的服务器时全部退化为空 */
function buildMcpSection(
  host: AgentHost,
  options: TurnToolOptions,
  policy: FsPolicy,
  multimodal: boolean,
): BuiltMcpTools {
  const settings = host.getSettings();
  const empty: BuiltMcpTools = {
    tools: [],
    catalogOnly: [],
    servers: [],
  };
  if (!settings.mcp.enabled) return empty;

  const mcp = getService(host.ctx, McpService);
  if (!mcp) {
    host.logger.debug("[agent] mcp 服务未加载，跳过 MCP 工具注入");
    return empty;
  }

  return buildMcpTools({
    mcp,
    settings: settings.mcp,
    level: policy.level,
    userId: options.userId,
    imageDir: mcpImageDir(policy.workspaceRoot),
    approvals: host.approvals,
    multimodal,
    ...(options.describeImages ? { describeImages: options.describeImages } : {}),
    requestApproval: (notice) =>
      requestMcpApproval(host, options, policy, notice),
    announce: async (notice) => {
      if (isQuietMode(policy.level) || !options.bot) return;
      await options.reporter.announce({
        command: `mcp_call ${notice.tool}`,
        cwd: policy.workspaceRoot,
        level: policy.level,
        purpose: notice.purpose,
      });
    },
  });
}

/** 走与 bash 同一条聊天内审批链路 */
async function requestMcpApproval(
  host: AgentHost,
  options: TurnToolOptions,
  policy: FsPolicy,
  notice: McpApprovalNotice,
): Promise<boolean> {
  const timeoutMs = host.getSettings().bash.approvalTimeoutMs;
  const { approval, promise } = host.approvals.create(
    {
      kind: "mcp",
      userId: options.userId,
      target: notice.tool,
      scope: notice.server,
      level: policy.level,
      purpose: notice.purpose,
      reason: `MCP 工具调用（${notice.server}）`,
    },
    timeoutMs,
  );
  await options.reporter
    .approval({
      id: approval.id,
      command: `${notice.tool}\n参数：${JSON.stringify(notice.args ?? {}).slice(0, 300)}`,
      cwd: policy.workspaceRoot,
      level: policy.level,
      purpose: notice.purpose,
      reason: approval.reason,
    })
    .catch(() => {});
  return promise;
}

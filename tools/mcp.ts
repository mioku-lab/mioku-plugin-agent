import * as path from "node:path";
import type { AITool } from "mioku";
import { TOOL_RESULT_FOLLOWUP_KEY } from "mioku";
import type {
  McpApprovalMode,
  McpServerStatus,
  McpServiceApi,
  McpToolInfo,
} from "mioku-service-mcp";
import type { AgentPermissionLevel, McpAgentConfig } from "../types";
import type { ApprovalManager } from "./approval";
import { readImageDataUrl } from "../core/download";

/** 每个工具最多回给模型的字符数，超出由服务截断后这里再兜一层 */
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_FOLLOWUP_IMAGES = 4;

/** 兜底调用工具的名字，与 MCP 工具前缀不冲突 */
export const MCP_CALL_TOOL = "mcp_call";

export interface McpToolDeps {
  mcp: McpServiceApi;
  settings: McpAgentConfig;
  level: AgentPermissionLevel;
  userId: string;
  /** 图片落盘目录：会话工作区下的 mcp/ */
  imageDir: string;
  approvals: ApprovalManager;
  /** 需要审批时通知用户；返回是否批准 */
  requestApproval(notice: McpApprovalNotice): Promise<boolean>;
  /** 审批通过后的执行告知（full 模式会攒进操作流水） */
  announce?(notice: McpApprovalNotice): Promise<void>;
  multimodal: boolean;
  /** 非多模态时把图片交给视觉模型转成描述 */
  describeImages?: (urls: string[]) => Promise<string>;
}

export interface McpApprovalNotice {
  /** 模型可见工具名 */
  tool: string;
  server: string;
  args: Record<string, unknown>;
  level: AgentPermissionLevel;
  purpose: string;
}

function truncate(text: string, max: number): string {
  const value = String(text ?? "").trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function describeArgs(args: Record<string, unknown>): string {
  const text = JSON.stringify(args ?? {});
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

async function toDataUrls(files: string[]): Promise<string[]> {
  const urls: string[] = [];
  for (const file of files.slice(0, MAX_FOLLOWUP_IMAGES)) {
    try {
      urls.push(await readImageDataUrl(file));
    } catch {
      // 读不动就跳过，不影响文本结果
    }
  }
  return urls;
}

/** 把服务的执行结果折成工具循环能吃的返回值 */
async function shapeResult(
  deps: McpToolDeps,
  tool: McpToolInfo,
  result: Awaited<ReturnType<McpServiceApi["callTool"]>>,
): Promise<Record<string, unknown>> {
  if (result.isError) {
    return {
      success: false,
      error: result.text || `MCP 工具 ${tool.publicName} 执行失败`,
      server: tool.server,
      tool: tool.tool,
    };
  }

  const base: Record<string, unknown> = {
    server: tool.server,
    tool: tool.tool,
    content: result.text,
    durationMs: result.durationMs,
  };
  if (result.truncated) base.truncated = true;

  const files = result.images.map((image) => image.path);
  if (files.length === 0) return base;
  base.files = files;

  if (deps.multimodal) {
    const urls = await toDataUrls(files);
    if (urls.length > 0) {
      base[TOOL_RESULT_FOLLOWUP_KEY] = {
        text: `MCP 工具 ${tool.publicName} 返回了 ${urls.length} 张图片。`,
        images: urls.map((url) => ({ url })),
      };
    }
    return base;
  }

  const urls = await toDataUrls(files);
  if (urls.length > 0 && deps.describeImages) {
    const description = await deps
      .describeImages(urls)
      .catch((err) => `图片描述失败：${err}`);
    base.content = [String(base.content ?? ""), `[图片内容] ${description}`]
      .filter(Boolean)
      .join("\n\n");
  }
  return base;
}

/**
 * 审批闸门：`yolo` 档一律放行。
 * `always` 要用户批准，`auto` 只推送执行告知，`never` 完全静默。
 */
async function gate(
  deps: McpToolDeps,
  notice: McpApprovalNotice,
  mode: McpApprovalMode,
): Promise<boolean> {
  if (deps.level === "yolo") return true;
  if (mode === "never") return true;
  if (mode === "auto") {
    await deps.announce?.(notice).catch(() => {});
    return true;
  }
  return deps.requestApproval(notice).catch(() => false);
}

/** 一个 MCP 工具对应的 AITool */
function createTool(
  deps: McpToolDeps,
  tool: McpToolInfo,
  mode: McpApprovalMode,
): AITool {
  const noticeFor = (args: Record<string, unknown>): McpApprovalNotice => ({
    tool: tool.publicName,
    server: tool.server,
    args,
    level: deps.level,
    purpose: truncate(
      `${tool.server} 的 ${tool.tool}：${describeArgs(args)}`,
      300,
    ),
  });

  return {
    name: tool.publicName,
    description: truncate(
      `[MCP:${tool.server}] ${tool.description || tool.tool}`,
      MAX_DESCRIPTION_CHARS,
    ),
    parameters: tool.parameters,
    handler: async (args: Record<string, unknown>) => {
      const approved = await gate(deps, noticeFor(args ?? {}), mode);
      if (!approved) {
        return {
          success: false,
          error:
            "The user denied this MCP tool call (or the approval timed out). Do not retry it unchanged.",
        };
      }

      const result = await deps.mcp.callTool(tool.publicName, args ?? {}, {
        imageDir: deps.imageDir,
      });
      return shapeResult(deps, tool, result);
    },
  };
}

/**
 * 兜底工具：按服务器上的原始名调用。
 * 被预算挤成 catalogOnly 的工具只能走这里，失败时回吐 schema 让模型自纠。
 */
function createCallTool(deps: McpToolDeps, servers: McpServerStatus[]): AITool {
  return {
    name: MCP_CALL_TOOL,
    description:
      "Call any MCP tool by server and original tool name. Use this for tools that are listed in the MCP catalog but not exposed as first-class tools.",
    parameters: {
      type: "object",
      properties: {
        server: {
          type: "string",
          description: `MCP server name. Connected: ${servers
            .filter((server) => server.state === "ready")
            .map((server) => server.name)
            .join(", ")}`,
        },
        tool: {
          type: "string",
          description: "The original tool name as listed on that server.",
        },
        arguments: {
          type: "object",
          description: "Arguments object matching the tool's input schema.",
        },
      },
      required: ["server", "tool"],
    },
    handler: async (args: Record<string, unknown>) => {
      const server = String(args?.server ?? "").trim();
      const toolName = String(args?.tool ?? "").trim();
      if (!server || !toolName) {
        return { error: "server 与 tool 都必须是非空字符串" };
      }

      const target = deps.mcp
        .listAllTools()
        .find((item) => item.server === server && item.tool === toolName);
      if (!target) {
        const known = deps.mcp
          .listAllTools()
          .filter((item) => item.server === server)
          .map((item) => item.tool);
        return {
          error: `服务器 "${server}" 上没有名为 "${toolName}" 的工具`,
          ...(known.length > 0 ? { availableTools: known } : {}),
        };
      }

      const notice: McpApprovalNotice = {
        tool: target.publicName,
        server,
        args: (args?.arguments ?? {}) as Record<string, unknown>,
        level: deps.level,
        purpose: truncate(
          `mcp_call ${server}/${toolName}：${describeArgs((args?.arguments ?? {}) as Record<string, unknown>)}`,
          300,
        ),
      };
      const status = servers.find((item) => item.name === server);
      const approved = await gate(deps, notice, status?.approval ?? "always");
      if (!approved) {
        return { success: false, error: "The user denied this MCP tool call." };
      }

      const result = await deps.mcp.callTool(
        target.publicName,
        (args?.arguments ?? {}) as Record<string, unknown>,
        { imageDir: deps.imageDir },
      );
      if (result.isError) {
        // 参数猜错时把 schema 回给模型
        return {
          success: false,
          error: result.text,
          inputSchema: target.parameters,
        };
      }
      return shapeResult(deps, target, result);
    },
  };
}

export interface BuiltMcpTools {
  tools: AITool[];
  /** 目录里没进工具表的工具，交给系统提示词 */
  catalogOnly: McpToolInfo[];
  servers: McpServerStatus[];
}

/**
 * 构建本回合的 MCP 工具表。
 * `read-only` / `workspace-write` 不注入：这两个级别连写文件都不允许。
 */
export function buildMcpTools(deps: McpToolDeps): BuiltMcpTools {
  if (!deps.settings.enabled) return { tools: [], catalogOnly: [], servers: [] };
  if (deps.level === "read-only" || deps.level === "workspace-write") {
    return { tools: [], catalogOnly: [], servers: [] };
  }

  const servers = deps.mcp.listServers().filter((server) => server.state === "ready");
  if (servers.length === 0) return { tools: [], catalogOnly: [], servers: [] };

  const ready = new Set(servers.map((server) => server.name));
  const all = deps.mcp.listAllTools().filter((tool) => ready.has(tool.server));

  const budget = deps.settings.maxTools > 0 ? deps.settings.maxTools : all.length;
  const exposed = all.filter((tool) => !tool.catalogOnly).slice(0, budget);
  const exposedNames = new Set(exposed.map((tool) => tool.publicName));
  const catalogOnly = all.filter((tool) => !exposedNames.has(tool.publicName));

  const tools = exposed.map((tool) =>
    createTool(deps, tool, approvalOf(servers, tool.server)),
  );
  // 有工具进不了工具表时才需要兜底入口，否则不占位置
  if (catalogOnly.length > 0) {
    tools.push(createCallTool(deps, servers));
  }

  return { tools, catalogOnly, servers };
}

function approvalOf(servers: McpServerStatus[], name: string): McpApprovalMode {
  return servers.find((server) => server.name === name)?.approval ?? "always";
}

/** 会话工作区里的 MCP 附件目录 */
export function mcpImageDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, "mcp");
}

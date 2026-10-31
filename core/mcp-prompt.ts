import type { McpServerStatus, McpToolInfo } from "mioku-service-mcp";

const CATALOG_LIMIT = 60;
const DESCRIPTION_CHARS = 140;

export interface McpPromptInput {
  servers: McpServerStatus[];
  /** 没进工具表、只在目录里出现的工具 */
  catalogOnly: McpToolInfo[];
  /** 是否注入了 mcp_call 兜底工具 */
  hasCallTool: boolean;
}

/**
 * MCP 段落属稳定区：只随服务器集合与目录变化，
 * 绝不写入连接状态、时间或错误信息，否则会打掉 prompt 前缀缓存。
 */
export function buildMcpSection(input: McpPromptInput): string {
  const { servers, catalogOnly, hasCallTool } = input;
  if (servers.length === 0) return "";

  const lines = [
    "## MCP Servers",
    `You are connected to these Model Context Protocol servers: ${servers
      .map((server) => server.name)
      .join(", ")}.`,
    "Their tools are named `mcp__<server>__<tool>`; call them like any other tool.",
  ];

  if (catalogOnly.length > 0) {
    lines.push(
      "",
      `These additional tools are available on those servers but are not loaded as first-class tools: ${
        hasCallTool
          ? "call them with the `mcp_call` tool, passing `server`, `tool` and `arguments`."
          : "they cannot be called in this session."
      }`,
    );
    for (const tool of catalogOnly.slice(0, CATALOG_LIMIT)) {
      const description = String(tool.description ?? "").trim();
      const clipped =
        description.length > DESCRIPTION_CHARS
          ? `${description.slice(0, DESCRIPTION_CHARS)}…`
          : description;
      lines.push(`- ${tool.server}/${tool.tool}${clipped ? `: ${clipped}` : ""}`);
    }
    if (catalogOnly.length > CATALOG_LIMIT) {
      lines.push(`- …and ${catalogOnly.length - CATALOG_LIMIT} more`);
    }
  }

  return lines.join("\n");
}

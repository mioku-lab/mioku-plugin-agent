import type { AITool } from "mioku";
import type { AgentHost } from "../types";
import type { AgentMemoryKind } from "../memory/types";

export function createMemoryTools(
  host: AgentHost,
  scope: string,
  sessionId: string,
): AITool[] {
  const config = host.getMemory();
  const memory = host.memory;
  if (!memory || !config.enabled || !config.toolEnabled) return [];

  const tools: AITool[] = [
    {
      name: "memory",
      description:
        "维护你的长期记忆（跨会话保留）。action=add 记一条；update 改一条；forget 删一条；list 列出最近的。只记真正长期有用的事实：用户的偏好、环境、项目约定、做过的决定、人。不要记一次性的任务细节。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["add", "update", "forget", "list"],
            description: "要做的操作",
          },
          text: {
            type: "string",
            description:
              "action=add/update 时的记忆正文：一句完整、具体、能独立看懂的话，带必要的路径/版本/人名/数字。不要写「用户喜欢某物」这种没有对象的空话",
          },
          id: {
            type: "number",
            description: "action=update/forget 时的记忆 id",
          },
          kind: {
            type: "string",
            enum: [
              "fact",
              "preference",
              "project",
              "decision",
              "person",
              "environment",
              "other",
            ],
            description: "记忆类别",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "可选标签",
          },
          importance: {
            type: "number",
            description: "1~5，5 表示非常重要",
          },
        },
        required: ["action"],
      },
      handler: async (args: Record<string, unknown>) => {
        const action = String(args.action ?? "add").toLowerCase();
        try {
          if (action === "list") {
            const items = memory.list(scope, 20);
            if (items.length === 0)
              return { success: true, result: "还没有长期记忆。" };
            return {
              success: true,
              result: items
                .map(
                  (item) =>
                    `#${item.id} [${item.kind}${item.importance >= 4 ? "!" : ""}] ${item.text}${item.tags.length ? `（${item.tags.join("、")}）` : ""}`,
                )
                .join("\n"),
            };
          }

          if (action === "forget") {
            const id = Number(args.id);
            if (!Number.isFinite(id) || id <= 0) {
              return { success: false, error: "forget 需要 id" };
            }
            const ok = await memory.forget(scope, id);
            return ok
              ? { success: true, result: `已删除记忆 #${id}` }
              : { success: false, error: `没有找到记忆 #${id}` };
          }

          const text = String(args.text ?? "").trim();
          if (!text) return { success: false, error: "text 不能为空" };

          if (action === "update") {
            const id = Number(args.id);
            if (!Number.isFinite(id) || id <= 0) {
              return { success: false, error: "update 需要 id" };
            }
            const existing = memory
              .list(scope, 500)
              .find((item) => item.id === id);
            if (!existing)
              return { success: false, error: `没有找到记忆 #${id}` };
            const result = await memory.remember(scope, {
              text,
              kind: (args.kind as AgentMemoryKind) ?? existing.kind,
              tags: Array.isArray(args.tags)
                ? args.tags.map((tag) => String(tag))
                : undefined,
              importance: Number(args.importance ?? existing.importance),
              sourceSessionId: sessionId,
            });
            return {
              success: true,
              result: result.merged
                ? `已合并进记忆 #${result.id}`
                : `已改成新记忆 #${result.id}`,
            };
          }

          const result = await memory.remember(scope, {
            text,
            kind: (args.kind as AgentMemoryKind) ?? "fact",
            tags: Array.isArray(args.tags)
              ? args.tags.map((tag) => String(tag))
              : [],
            importance: Number(args.importance ?? 3),
            sourceSessionId: sessionId,
          });
          return {
            success: true,
            result: result.merged
              ? `和已有记忆很接近，已合并进 #${result.id}`
              : `已记住 #${result.id}`,
          };
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
    },
    {
      name: "recall",
      description:
        "检索历史：scope=memory 查长期记忆，scope=sessions 查过去会话的摘要（能定位到会话 id，可让用户 .agent resume），scope=group 查 chat 插件里的群聊记录（不给 group 会先列出可查的群）。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "要查的内容，自然语言描述" },
          scope: {
            type: "string",
            enum: ["memory", "sessions", "group"],
            description: "查哪里，默认 memory",
          },
          group: {
            type: "string",
            description: "scope=group 时的群号或群名",
          },
          limit: { type: "number", description: "最多返回几条，默认 8" },
        },
        required: ["query"],
      },
      handler: async (args: Record<string, unknown>) => {
        const query = String(args.query ?? "").trim();
        if (!query) return { success: false, error: "query 不能为空" };
        const which = String(args.scope ?? "memory").toLowerCase();
        if (which === "group" && !config.groupLookupEnabled) {
          return { success: false, error: "群聊资料查找已在配置中关闭" };
        }
        try {
          const result = await memory.recall(scope, {
            query,
            scope: which as "memory" | "sessions" | "group",
            ...(args.group ? { group: String(args.group) } : {}),
            ...(args.limit ? { limit: Number(args.limit) } : {}),
          });
          return {
            success: true,
            found: Boolean(result),
            result: result || "没有查到相关内容。别硬编。",
          };
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
    },
  ];

  return tools;
}

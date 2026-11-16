import type { AITool, SkillPermissionRole } from "mioku";
import type { PluginRuntime } from "../core/plugin-runtime";

export interface PluginSkillToolDeps {
  runtime: PluginRuntime;
  /** 会话作用域，加载表按它分桶 */
  scope: string;
  role: SkillPermissionRole;
}

/** 列出并加载其他 mioku 插件注册的 AISkill 工具 */
export function createPluginSkillTool(deps: PluginSkillToolDeps): AITool {
  return {
    name: "plugin_skill",
    description:
      "List or load capabilities exposed by other Mioku plugins (music, media, help, news, ...). " +
      'Use action "list" to see the available plugin skills, then action "load" with the exact ' +
      "skill name to add its tools to this conversation. Loaded tools are callable from the next " +
      "step onward. Only load a skill when the user's request actually needs it.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "load", "unload"],
          description: "list available plugin skills, load one, or unload one",
        },
        name: {
          type: "string",
          description: "Plugin skill name, required for load and unload",
        },
      },
      required: ["action"],
    },
    handler: async (args) => {
      const action = String(args?.action ?? "list")
        .trim()
        .toLowerCase();
      const name = String(args?.name ?? "").trim();

      if (action === "list") {
        const skills = deps.runtime.available(deps.role);
        return {
          skills: skills.map((skill) => ({
            name: skill.name,
            description: skill.description,
            permission: skill.permission,
            tools: skill.tools.map((tool) => `${skill.name}-${tool.name}`),
          })),
          loaded: deps.runtime.loadedNames(deps.scope),
          note: "Load a skill with plugin_skill {action:'load', name}, then call its tools by their prefixed names.",
        };
      }

      if (action === "load") {
        if (!name) return { error: "name must be a non-empty string" };
        const result = deps.runtime.load(deps.scope, name, deps.role);
        if ("error" in result) return { error: result.error };
        return {
          success: true,
          skill: result.skill.name,
          tools: result.tools.map((tool) => ({
            name: `${result.skill.name}-${tool.name}`,
            description: tool.description,
          })),
          note: "The tools above are available now; call them in the next step.",
        };
      }

      if (action === "unload") {
        if (!name) return { error: "name must be a non-empty string" };
        const removed = deps.runtime.unload(deps.scope, name);
        return removed
          ? { success: true, unloaded: name }
          : { error: `插件技能 ${name} 当前未加载` };
      }

      return {
        error: `Unknown action "${action}", expected list / load / unload`,
      };
    },
  };
}

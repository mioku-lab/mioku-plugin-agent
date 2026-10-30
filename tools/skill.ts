import type { AITool } from "mioku";
import { SKILL_NAME_PATTERN } from "mioku";
import type { SkillRuntime } from "../core/skill-runtime";

export interface SkillToolDeps {
  runtime: SkillRuntime;
  /** 会话作用域，激活表按它分桶 */
  scope: string;
}

/** 渐进披露第二级：把正文交给模型 */
export function createSkillTool(deps: SkillToolDeps): AITool {
  return {
    name: "skill",
    description:
      "Load the full instructions for an available skill. Call this with the exact skill name from the available-skills list before acting on a task that names or clearly matches that skill.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The exact skill name from the available skills list.",
        },
      },
      required: ["name"],
    },
    handler: async (args) => {
      const name = String(args?.name ?? "").trim();
      if (!name) return { error: "name must be a non-empty string" };
      if (!SKILL_NAME_PATTERN.test(name)) {
        return { error: `Invalid skill name "${name}"` };
      }

      const definition = await deps.runtime.loadForModel(name, deps.scope);
      if (!definition) {
        return {
          error: `Skill "${name}" is unknown, unavailable, or not model-invocable`,
        };
      }

      deps.runtime.activate(deps.scope, definition);
      return {
        name: definition.name,
        source: definition.rootId,
        dir: definition.dir,
        content: deps.runtime.render(definition),
      };
    },
  };
}

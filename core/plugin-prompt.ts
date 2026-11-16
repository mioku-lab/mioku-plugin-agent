import type { PluginSkillSummary } from "./plugin-runtime";
import { truncate } from "./format";

const DESCRIPTION_MAX = 200;

/** 插件能力目录，放在提示词的稳定区 */
export function buildPluginCatalogSection(
  skills: readonly PluginSkillSummary[],
  loaded: readonly string[],
): string {
  if (skills.length === 0) return "";
  const loadedSet = new Set(loaded);
  const lines = [
    "## Plugin Capabilities",
    'Mioku plugins expose extra tool bundles. Use the plugin_skill tool to load one when the task needs it (action "load" plus the skill name); its tools become callable in the next step.',
  ];
  for (const skill of skills) {
    const marks = [
      `${skill.tools.length} 个工具`,
      skill.permission,
      loadedSet.has(skill.name) ? "已加载" : "",
    ].filter(Boolean);
    lines.push(
      `- ${skill.name}（${marks.join("、")}）：${truncate(skill.description, DESCRIPTION_MAX)}`,
    );
  }
  return lines.join("\n");
}

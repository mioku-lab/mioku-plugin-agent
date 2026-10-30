import { renderSkillCatalog, type SkillSummary } from "mioku";
import type { ActiveSkill } from "./skill-runtime";

/** 渐进披露第一级：只列 name 与 description */
export function buildSkillCatalogSection(
  skills: readonly SkillSummary[],
  maxInPrompt: number,
  descriptionMaxLength?: number,
): string {
  if (skills.length === 0) return "";
  const limit = Math.max(1, Math.floor(maxInPrompt) || 1);
  const shown = skills.slice(0, limit);
  const hidden = skills.length - shown.length;

  const lines = [
    "## Skills",
    "A skill is a reusable set of task-specific instructions. The following skills are available in this session:",
    "",
    "<available_skills>",
    renderSkillCatalog(shown, { maxDescriptionLength: descriptionMaxLength }),
    "</available_skills>",
    "",
  ];
  if (hidden > 0) {
    lines.push(
      `另有 ${hidden} 个技能未在此列出，用户可以用 .agent skill list 查看。`,
      "",
    );
  }
  lines.push(
    "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.",
    "A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.",
    "Skills may bundle files (references/, scripts/, assets/). The `skill` tool returns the skill directory; read bundled files with `read`/`glob`/`grep` using that absolute path, and run scripts with `bash`.",
  );
  return lines.join("\n");
}

/** 已激活技能：只给名字与目录，正文已经给过了 */
export function buildLoadedSkillsSection(
  active: readonly ActiveSkill[],
): string {
  if (active.length === 0) return "";
  return [
    "## Loaded Skills",
    ...active.map(
      (item) => `- ${item.name}（目录：${item.dir}）`,
    ),
    "这些技能的正文已经给过你了，不要再调用 `skill` 工具重复加载；需要附带文件时用上面的目录拼绝对路径读取。",
  ].join("\n");
}

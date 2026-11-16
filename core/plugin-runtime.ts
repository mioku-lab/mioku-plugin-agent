import type {
  AIService,
  AISkill,
  AITool,
  MessageEvent,
  MiokuContext,
  SessionToolDefinition,
  SkillPermissionRole,
} from "mioku";
import { normalizeSkillPermissionRole } from "mioku";
import type { PluginsConfig } from "../types";

const ROLE_RANK: Record<SkillPermissionRole, number> = {
  member: 0,
  admin: 1,
  owner: 2,
  master: 3,
};

/** 传给插件工具 handler 的调用现场，字段与 chat 插件的约定一致 */
export interface PluginToolContext {
  ctx: MiokuContext;
  event: MessageEvent;
  rawEvent: MessageEvent;
  session_id: string;
  trigger_role: SkillPermissionRole;
  isMultimodal: boolean;
}

export interface PluginSkillSummary {
  name: string;
  description: string;
  permission: SkillPermissionRole;
  tools: Array<{ name: string; description: string }>;
}

export interface PluginRuntimeOptions {
  aiService: AIService;
  getConfig(): PluginsConfig;
  logger: {
    info(message: string): void;
    warn(message: string): void;
    debug(message: string): void;
  };
}

export type PluginLoadResult =
  | { skill: PluginSkillSummary; tools: PluginSkillSummary["tools"] }
  | { error: string };

function requiredRole(skill: AISkill): SkillPermissionRole {
  return normalizeSkillPermissionRole(skill.permission);
}

function hasPermission(role: SkillPermissionRole, skill: AISkill): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[requiredRole(skill)];
}

function summarize(skill: AISkill): PluginSkillSummary {
  return {
    name: skill.name,
    description: skill.description,
    permission: requiredRole(skill),
    tools: skill.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
    })),
  };
}

/**
 * 其他插件注册到 AI 服务的 AISkill 不会自动进入 agent 的工具表。
 * 这里按会话加载插件技能，加载后的工具在下一轮迭代即可调用。
 */
export class PluginRuntime {
  private readonly options: PluginRuntimeOptions;
  /** scope → 技能名 → 过期时间 */
  private readonly loaded = new Map<string, Map<string, number>>();

  constructor(options: PluginRuntimeOptions) {
    this.options = options;
  }

  private skills(): AISkill[] {
    const map = this.options.aiService.getAllSkills?.();
    if (!map) return [];
    return [...map.values()].filter((skill) => skill.tools.length > 0);
  }

  private skill(name: string): AISkill | undefined {
    return (
      this.options.aiService.getSkill?.(name) ??
      this.skills().find((item) => item.name === name)
    );
  }

  /** 当前用户权限可见、且有工具的插件技能 */
  available(role: SkillPermissionRole): PluginSkillSummary[] {
    if (!this.options.getConfig().enabled) return [];
    return this.skills()
      .filter((skill) => hasPermission(role, skill))
      .map(summarize)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private prune(scope: string): Map<string, number> {
    const entries = this.loaded.get(scope);
    if (!entries) return new Map();
    const now = Date.now();
    for (const [name, expiresAt] of entries) {
      if (expiresAt <= now) entries.delete(name);
    }
    if (entries.size === 0) {
      this.loaded.delete(scope);
      return new Map();
    }
    return entries;
  }

  loadedNames(scope: string): string[] {
    return [...this.prune(scope).keys()].sort();
  }

  load(
    scope: string,
    name: string,
    role: SkillPermissionRole,
  ): PluginLoadResult {
    const config = this.options.getConfig();
    if (!config.enabled) {
      return { error: "插件能力已关闭，请在 WebUI 的 agent 设置里打开" };
    }
    const skill = this.skill(String(name ?? "").trim());
    if (!skill) return { error: `没有名为 ${name} 的插件技能` };
    if (skill.tools.length === 0) {
      return { error: `插件技能 ${skill.name} 没有可调用的工具` };
    }
    if (!hasPermission(role, skill)) {
      return {
        error: `插件技能 ${skill.name} 需要 ${requiredRole(skill)} 权限，当前为 ${role}`,
      };
    }

    const entries = this.prune(scope);
    const activeTools = [...entries.keys()].reduce(
      (total, skillName) => total + (this.skill(skillName)?.tools.length ?? 0),
      0,
    );
    const already = entries.has(skill.name);
    if (!already && activeTools + skill.tools.length > config.maxTools) {
      return {
        error: `插件工具已达上限 ${config.maxTools} 个，请先卸载其他插件技能`,
      };
    }

    entries.set(skill.name, Date.now() + Math.max(1, config.ttlMs));
    this.loaded.set(scope, entries);
    this.options.logger.debug(
      `[agent] 插件技能已加载 | scope=${scope} skill=${skill.name} tools=${skill.tools.length}`,
    );
    const summary = summarize(skill);
    return { skill: summary, tools: summary.tools };
  }

  unload(scope: string, name: string): boolean {
    const entries = this.loaded.get(scope);
    if (!entries?.delete(String(name ?? "").trim())) return false;
    if (entries.size === 0) this.loaded.delete(scope);
    return true;
  }

  /** 已加载技能的工具表，名字带技能前缀以免撞名 */
  tools(scope: string, context: PluginToolContext): SessionToolDefinition[] {
    if (!this.options.getConfig().enabled) return [];
    const entries = this.prune(scope);
    if (entries.size === 0) return [];
    const result: SessionToolDefinition[] = [];
    for (const name of entries.keys()) {
      const skill = this.skill(name);
      if (!skill) continue;
      for (const tool of skill.tools) {
        const toolName = `${skill.name}-${tool.name}`;
        const definition: AITool = {
          ...tool,
          name: toolName,
          description: `[${skill.name}] ${tool.description}`,
          handler: (args) => tool.handler(args, context),
        };
        result.push({ name: toolName, tool: definition });
      }
    }
    return result;
  }

  /** 定期清掉过期会话，避免加载表只增不减 */
  cleanup(): void {
    const now = Date.now();
    for (const [scope, entries] of this.loaded) {
      for (const [name, expiresAt] of entries) {
        if (expiresAt <= now) entries.delete(name);
      }
      if (entries.size === 0) this.loaded.delete(scope);
    }
  }

  clear(scope?: string): void {
    if (scope) this.loaded.delete(scope);
    else this.loaded.clear();
  }
}

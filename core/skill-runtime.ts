import {
  createSkillCatalog,
  renderSkillContent,
  type SkillCatalog,
  type SkillDefinition,
  type SkillDiagnostic,
  type SkillRoot,
  type SkillSummary,
} from "mioku";
import type { SkillsConfig } from "../types";

/** 会话内已激活的技能 */
export interface ActiveSkill {
  name: string;
  dir: string;
  activatedAt: number;
  expiresAt: number;
}

export interface SkillRuntimeOptions {
  getConfig(): SkillsConfig;
  /** WebUI 里被关掉的技能名 */
  getDisabled(): readonly string[];
  logger: { info(message: string): void; warn(message: string): void };
}

/** 目录 + 会话级激活表；扫描走 mtime 缓存，装完不重启也能看见 */
export class SkillRuntime {
  private readonly options: SkillRuntimeOptions;
  private catalog: SkillCatalog | undefined;
  private catalogKey = "";
  private readonly activations = new Map<string, Map<string, ActiveSkill>>();
  private readonly injections = new Map<string, string[]>();

  constructor(options: SkillRuntimeOptions) {
    this.options = options;
  }

  get enabled(): boolean {
    return this.options.getConfig().enabled;
  }

  private catalogInstance(): SkillCatalog {
    const config = this.options.getConfig();
    const key = [
      config.extraRoots.join("\n"),
      config.rescanIntervalMs,
      config.maxResourceFiles,
    ].join("|");
    if (!this.catalog || key !== this.catalogKey) {
      this.catalog = createSkillCatalog({
        extraRoots: config.extraRoots,
        rescanIntervalMs: config.rescanIntervalMs,
        maxResourceFiles: config.maxResourceFiles,
        logger: this.options.logger,
      });
      this.catalogKey = key;
      this.options.logger.info(
        `[agent] 技能根已加载：${this.catalog.roots().map((root) => root.label).join(", ")}`,
      );
    }
    return this.catalog;
  }

  roots(): SkillRoot[] {
    return this.catalogInstance().roots();
  }

  async list(options: { force?: boolean } = {}): Promise<SkillSummary[]> {
    if (!this.enabled) return [];
    const skills = await this.catalogInstance().snapshot(options);
    return skills.filter((skill) => !this.isDisabled(skill.name));
  }

  /** 可进模型目录的技能 */
  async listModelInvocable(): Promise<SkillSummary[]> {
    const skills = await this.list();
    return skills.filter((skill) => skill.invoke.modelInvocable);
  }

  /** 允许用户显式调用的技能 */
  async listUserInvocable(): Promise<SkillSummary[]> {
    const skills = await this.list();
    return skills.filter((skill) => skill.invoke.userInvocable);
  }

  private isDisabled(name: string): boolean {
    return this.options.getDisabled().includes(name);
  }

  private async loadChecked(
    name: string,
    allowed: (skill: SkillSummary) => boolean,
    scope?: string,
  ): Promise<SkillDefinition | undefined> {
    if (!this.enabled) return undefined;
    // 停用也要拦在读取处，否则模型凭上一轮的目录仍能加载
    if (this.isDisabled(name)) return undefined;
    const catalog = this.catalogInstance();
    const definition = await catalog.load(name);
    if (!definition) return undefined;
    if (allowed(definition)) return definition;
    // 用户显式加载过的技能，本会话内允许模型再次取用
    if (scope && this.isActive(scope, name)) return definition;
    return undefined;
  }

  isActive(scope: string, name: string): boolean {
    return this.active(scope).some((item) => item.name === name);
  }

  loadForModel(name: string, scope?: string): Promise<SkillDefinition | undefined> {
    return this.loadChecked(
      name,
      (skill) => skill.invoke.modelInvocable,
      scope,
    );
  }

  loadForUser(name: string): Promise<SkillDefinition | undefined> {
    return this.loadChecked(name, (skill) => skill.invoke.userInvocable);
  }

  render(definition: SkillDefinition): string {
    return renderSkillContent(definition);
  }

  activate(scope: string, definition: SkillDefinition): ActiveSkill {
    const ttl = this.options.getConfig().activationTtlMs;
    const now = Date.now();
    const entry: ActiveSkill = {
      name: definition.name,
      dir: definition.dir,
      activatedAt: now,
      expiresAt: now + ttl,
    };
    let session = this.activations.get(scope);
    if (!session) {
      session = new Map();
      this.activations.set(scope, session);
    }
    session.set(entry.name, entry);
    return entry;
  }

  deactivate(scope: string, name: string): boolean {
    const session = this.activations.get(scope);
    if (!session) return false;
    const deleted = session.delete(name);
    if (session.size === 0) this.activations.delete(scope);
    return deleted;
  }

  deactivateAll(scope: string): number {
    const session = this.activations.get(scope);
    if (!session) return 0;
    const count = session.size;
    this.activations.delete(scope);
    return count;
  }

  active(scope: string): ActiveSkill[] {
    const session = this.activations.get(scope);
    if (!session) return [];
    const now = Date.now();
    const result: ActiveSkill[] = [];
    for (const [name, entry] of session) {
      if (now > entry.expiresAt) {
        session.delete(name);
        continue;
      }
      result.push(entry);
    }
    if (session.size === 0) this.activations.delete(scope);
    return result;
  }

  /** 用户显式调用时暂存正文，下一轮消费一次 */
  queueInjection(scope: string, text: string): void {
    const list = this.injections.get(scope);
    if (list) list.push(text);
    else this.injections.set(scope, [text]);
  }

  takeInjections(scope: string): string[] {
    const list = this.injections.get(scope);
    if (!list || list.length === 0) return [];
    this.injections.delete(scope);
    return list;
  }

  diagnostics(): SkillDiagnostic[] {
    return this.catalog?.diagnostics() ?? [];
  }

  /** 清空缓存与激活表（装卸 / 手工改盘后调用） */
  invalidate(): void {
    this.catalog?.invalidate();
    this.activations.clear();
    this.injections.clear();
  }
}

import type {
  AIInstance,
  AIService,
  ConfigService,
  MiokuContext,
  ScreenshotService,
  SkillPermissionRole,
} from "mioku";
import type { AgentDatabase } from "./db";
import type { SessionManager } from "./core/session";
import type { EmotionManager } from "./core/emotion";
import type { SkillRuntime } from "./core/skill-runtime";
import type { PluginRuntime } from "./core/plugin-runtime";
import type { ApprovalManager } from "./tools/approval";
import type { MemoryRuntime } from "./memory";
import type { AgentMemoryConfig } from "./memory/types";

export type AgentPermissionLevel =
  | "read-only"
  | "workspace-write"
  | "auto"
  | "full"
  | "yolo";

export interface AgentAccessConfig {
  allowAdmins: boolean;
  users: string[];
}

export interface AgentBaseConfig {
  access: AgentAccessConfig;
  workspaceDir: string;
  permissionLevel: AgentPermissionLevel;
  model: string;
}

export interface CompactionConfig {
  enabled: boolean;
  keepRecentMessages: number;
}

export interface WebSearchConfig {
  enabled: boolean;
  baseUrl: string;
  timeoutMs: number;
  defaultLimit: number;
  maxLimit: number;
  maxSearchCount: number;
}

export interface WebFetchConfig {
  enabled: boolean;
  timeoutMs: number;
  maxChars: number;
}

export interface BashConfig {
  enabled: boolean;
  timeoutMs: number;
  approvalTimeoutMs: number;
}

export interface SkillsConfig {
  enabled: boolean;
  /** 额外扫描根，支持 `~/` 简写 */
  extraRoots: string[];
  /** 注入系统提示词的技能数量上限 */
  maxInPrompt: number;
  /** 目录里每条描述的截断长度 */
  descriptionMaxLength: number;
  /** 激活有效期，毫秒 */
  activationTtlMs: number;
  /** 全量扫描间隔，毫秒；0 表示每轮都扫 */
  rescanIntervalMs: number;
  /** 单个技能的附带文件上限 */
  maxResourceFiles: number;
}

/** WebUI 里逐个技能的开关，单独存 config/agent/skills.json */
export interface SkillsStateConfig {
  /** 被关掉的技能名 */
  disabled: string[];
}

export interface McpAgentConfig {
  enabled: boolean;
  /** 进工具表的 MCP 工具数上限，防止挤掉内置工具 */
  maxTools: number;
}

/** 其他插件注册到 AI 服务的 AISkill 工具，按需加载 */
export interface PluginsConfig {
  enabled: boolean;
  /** 已加载的插件工具总数上限，防止挤掉内置工具 */
  maxTools: number;
  /** 加载有效期，毫秒 */
  ttlMs: number;
}

export interface AgentSettingsConfig {
  maxIterations: number;
  temperature: number;
  maxContextTokens: number;
  stream: boolean;
  enableMarkdownScreenshot: boolean;
  compaction: CompactionConfig;
  webSearch: WebSearchConfig;
  webFetch: WebFetchConfig;
  bash: BashConfig;
  skills: SkillsConfig;
  mcp: McpAgentConfig;
  plugins: PluginsConfig;
  dataCollection: { enabled: boolean };
  debug: boolean;
}

export interface ChatEmotionConfig {
  defaultEmotion: string;
  emotions: Record<string, { examples: string[] }>;
}

export interface ChatSharedConfig {
  persona: string;
  replyStyle: string;
  emotion: ChatEmotionConfig | null;
}

export interface ResolvedModel {
  instance: AIInstance;
  model: string;
  working: AIInstance;
  workingModel: string;
  vision: AIInstance | undefined;
  visionModel: string;
  isMultimodal: boolean;
  contextWindow: number;
}

export interface AgentHost {
  ctx: MiokuContext;
  aiService: AIService;
  configService: ConfigService | undefined;
  screenshot: ScreenshotService | undefined;
  db: AgentDatabase;
  approvals: ApprovalManager;
  sessions: SessionManager;
  emotions: EmotionManager;
  skills: SkillRuntime;
  /** 其他插件的 AISkill 工具 */
  pluginRuntime: PluginRuntime;
  /** 长期记忆；vector 服务缺失时仍可用（退化为关键词） */
  memory?: MemoryRuntime;
  getMemory(): AgentMemoryConfig;
  getBase(): AgentBaseConfig;
  getSettings(): AgentSettingsConfig;
  getChatShared(): Promise<ChatSharedConfig>;
  resolveModel(): ResolvedModel | null;
  workspaceRoot(userId: string): string;
  isAllowed(userId: string): Promise<boolean>;
  /** 用户对应的技能权限角色 */
  role(userId: string): SkillPermissionRole;
  updateBase(patch: Partial<AgentBaseConfig>): Promise<void>;
  logger: MiokuContext["logger"];
}

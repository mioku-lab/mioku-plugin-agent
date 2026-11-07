/** agent 长期记忆配置（agent/memory） */
export interface AgentMemoryConfig {
  /** 总开关 */
  enabled: boolean;
  /** 每轮把相关记忆注入 user 消息 */
  injectEnabled: boolean;
  injectTopK: number;
  injectMaxChars: number;
  injectTimeoutMs: number;
  /** 记忆保留时长（月），默认 3 */
  retentionMonths: number;
  /** 每个用户记忆条数上限 */
  maxPerUser: number;
  /** 压缩历史时顺带抽取长期记忆（不额外调用模型） */
  autoExtract: boolean;
  /** 暴露 memory / recall 工具 */
  toolEnabled: boolean;
  /** 把历史会话摘要入库，支持「上次那个项目」式回溯 */
  indexSessions: boolean;
  /** 允许查询 chat 插件的群聊记忆 */
  groupLookupEnabled: boolean;
  /** 注入块缓存时长（毫秒），0 表示不缓存 */
  cacheTtlMs: number;
}

export type AgentMemoryKind =
  | "fact"
  | "preference"
  | "project"
  | "decision"
  | "person"
  | "environment"
  | "other";

export interface AgentMemory {
  id?: number;
  /** 隔离键：适配器 + 用户 */
  scope: string;
  kind: AgentMemoryKind;
  text: string;
  tags: string[];
  importance: number;
  sourceSessionId?: string;
  sourceMessageId?: string;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgentMemoryStats {
  items: number;
  lastAt: number;
}

/** chat 插件暴露的群资料接口（鸭子类型，避免跨包依赖） */
export interface GroupMemoryApi {
  listGroups(): Array<{ groupId: string; groupName?: string; items: number }>;
  recallContext(input: {
    group: string;
    query: string;
    days?: number;
    limit?: number;
  }): Promise<string>;
  memberProfile(input: { group: string; who: string }): Promise<string>;
  forget(input: { group: string; memoryId: number }): Promise<boolean>;
}

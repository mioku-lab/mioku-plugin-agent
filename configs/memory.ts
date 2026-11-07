import type { AgentMemoryConfig } from "../memory/types";

export const MEMORY_CONFIG: AgentMemoryConfig = {
  enabled: true,
  injectEnabled: true,
  injectTopK: 5,
  injectMaxChars: 700,
  injectTimeoutMs: 250,
  retentionMonths: 3,
  maxPerUser: 2000,
  autoExtract: true,
  toolEnabled: true,
  indexSessions: true,
  groupLookupEnabled: true,
  cacheTtlMs: 90_000,
};

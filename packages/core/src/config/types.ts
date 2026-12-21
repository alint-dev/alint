export type ModelSize = 'large' | 'medium' | 'small'

export interface ProviderDefinition {
  /**
   * Stable cache identity for adapter-backed providers whose runtime `endpoint` is ephemeral
   * (such as a per-process loopback ACP gateway). When defined, core hashes this value in place
   * of `endpoint` when computing `modelHash`.
   */
  cacheKey?: unknown
  endpoint: string
  headers?: Record<string, string>
  id: string
  models: SetupModelDefinition[]
  type: ProviderType
}

export type ProviderType = 'openai-compatible'

export interface RunnerCacheConfig {
  enabled?: boolean
  location?: string
}

export interface RunnerConfig {
  /** Retries after the initial attempt for replay-safe agent failures. @default 2 */
  agentRetries?: number
  cache?: boolean | RunnerCacheConfig
  ruleConcurrency?: number
  stats?: boolean | RunnerStatsConfig
  timeoutMs?: number
}

export interface RunnerStatsConfig {
  enabled?: boolean
  location?: string
  retentionMonths?: number
}

export interface SetupConfig {
  providers: ProviderDefinition[]
  runner?: RunnerConfig
  version: 1
}

export interface SetupModelDefinition {
  aliases?: string[]
  capabilities?: string[]
  contextWindow?: number
  defaultParams?: Record<string, unknown>
  id: string
  name?: string
  size?: ModelSize
}

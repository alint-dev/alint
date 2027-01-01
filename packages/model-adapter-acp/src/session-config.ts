import type {
  ActiveSession,
  ClientContext,
  NewSessionResponse,
  SessionConfigOption,
  SessionConfigSelectOption,
  SessionConfigSelectOptions,
} from '@agentclientprotocol/sdk/unstable'

import { methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import { errorMessageFrom } from '@moeru/std/error'
import { array, nonEmpty, nullish, object, pipe, safeParse, string } from 'valibot'

export type AcpConfigOptionValue = boolean | string

export interface ProbedAcpCapabilities {
  configOptions: SessionConfigOption[]
  currentModelId?: string
  models: ProbedAcpModel[]
}

export interface ProbedAcpModel {
  description?: string
  id: string
  name?: string
}

export interface SessionConfiguration {
  configOptions?: Record<string, AcpConfigOptionValue>
  model?: string
}

type SelectConfigOption = Extract<SessionConfigOption, { type: 'select' }>

/**
 * Error thrown when an ACP session cannot satisfy the configured model or config options.
 *
 * Mapped by the gateway to HTTP 400 so callers see the exact configuration problem.
 */
export class SessionConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SessionConfigurationError'
  }
}

const legacySetModelMethod = 'session/set_model'
const jsonRpcMethodNotFound = -32601

// NOTICE: `@agentclientprotocol/sdk` 2.4.0 removed legacy `models` from `NewSessionResponse`,
// but `ClientContext.buildSession()` keeps the raw JSON-RPC response intact at runtime.
const legacyModelsSchema = object({
  availableModels: nullish(array(object({
    description: nullish(string()),
    modelId: pipe(string(), nonEmpty()),
    name: nullish(string()),
  })), []),
  currentModelId: nullish(pipe(string(), nonEmpty())),
})

/**
 * Applies configured model and session config options to a newly created ACP session.
 *
 * Model selection runs first because switching models can change the valid values of
 * dependent config options (such as reasoning effort / thought level). Prefers stable
 * `configOptions` + `session/set_config_option` and falls back to legacy `session/set_model`.
 */
export async function configureSession(
  context: ClientContext,
  session: ActiveSession,
  config: SessionConfiguration,
): Promise<void> {
  const configEntries = Object.entries(config.configOptions ?? {})
  if (config.model === undefined && configEntries.length === 0) {
    return
  }

  let currentConfigOptions = session.newSessionResponse.configOptions ?? undefined
  let configuredModelConfigId: string | undefined

  if (config.model !== undefined) {
    const modelOption = findModelConfigOption(currentConfigOptions)

    if (modelOption !== undefined) {
      if (config.configOptions && Object.hasOwn(config.configOptions, modelOption.id) && config.configOptions[modelOption.id] !== config.model) {
        throw new SessionConfigurationError(
          `Conflicting ACP model configuration: "model" is "${config.model}" while "config_options.${modelOption.id}" is ${JSON.stringify(config.configOptions[modelOption.id])}.`,
        )
      }

      const availableValues = assertValidSelectValue(modelOption, config.model, 'model')
      configuredModelConfigId = modelOption.id

      if (modelOption.currentValue !== config.model) {
        currentConfigOptions = await sendSetConfigOption(context, session.sessionId, modelOption.id, config.model, availableValues)
      }
    }
    else {
      const legacyModels = parseLegacyModels(session.newSessionResponse)
      const availableIds = legacyModels?.models.map(item => item.id) ?? []

      if (availableIds.length > 0 && !availableIds.includes(config.model)) {
        throw new SessionConfigurationError(
          `Unknown ACP model "${config.model}". Available models: ${availableIds.join(', ')}.`,
        )
      }

      if (legacyModels?.currentModelId !== config.model) {
        // Probes `session/set_model` even when `session/new` omitted `models`, for legacy agents
        // that support the method without advertising metadata upfront.
        await sendLegacySetModel(context, session.sessionId, config.model, availableIds)
      }
    }
  }

  for (const [configId, value] of configEntries) {
    if (configId === configuredModelConfigId) {
      continue
    }

    let availableValues: string[] | undefined
    if (currentConfigOptions !== undefined) {
      const option = currentConfigOptions.find(item => item.id === configId)

      if (option === undefined) {
        const availableIds = currentConfigOptions.map(item => item.id)
        throw new SessionConfigurationError(
          availableIds.length > 0
            ? `Unknown ACP config option "${configId}". Available config options: ${availableIds.join(', ')}.`
            : `Unknown ACP config option "${configId}". The ACP agent exposed no config options.`,
        )
      }

      if (option.type === 'boolean' && typeof value !== 'boolean') {
        throw new SessionConfigurationError(`ACP config option "${configId}" expects a boolean value.`)
      }

      if (option.type === 'select' && typeof value !== 'string') {
        throw new SessionConfigurationError(`ACP config option "${configId}" expects a string value.`)
      }

      if (option.type === 'select') {
        availableValues = assertValidSelectValue(option, value as string, 'config')
      }

      if (option.currentValue === value) {
        continue
      }
    }

    currentConfigOptions = await sendSetConfigOption(context, session.sessionId, configId, value, availableValues)
  }
}

/** Extracts discovered models and config options from an ACP `session/new` response. */
export function extractProbedCapabilities(response: NewSessionResponse): ProbedAcpCapabilities {
  const configOptions = response.configOptions ?? []
  const modelOption = findModelConfigOption(configOptions)

  if (modelOption !== undefined) {
    return {
      configOptions,
      currentModelId: modelOption.currentValue,
      models: flattenSelectOptions(modelOption.options).map(choice => ({
        ...(choice.description
          ? { description: choice.description }
          : {}),
        id: choice.value,
        name: choice.name,
      })),
    }
  }

  const legacyModels = parseLegacyModels(response)
  return {
    configOptions,
    ...(legacyModels?.currentModelId === undefined
      ? {}
      : { currentModelId: legacyModels.currentModelId }),
    models: legacyModels?.models ?? [],
  }
}

export function flattenSelectOptions(options: SessionConfigSelectOptions): SessionConfigSelectOption[] {
  return options.flatMap(entry => 'options' in entry
    ? entry.options
    : [entry])
}

function assertValidSelectValue(
  option: SelectConfigOption,
  value: string,
  kind: 'config' | 'model',
): string[] {
  const values = flattenSelectOptions(option.options).map(choice => choice.value)
  if (values.length > 0 && !values.includes(value)) {
    const label = kind === 'model'
      ? `Unknown ACP model "${value}" for config option "${option.id}". Available models`
      : `Invalid value "${value}" for ACP config option "${option.id}". Available values`
    throw new SessionConfigurationError(`${label}: ${values.join(', ')}.`)
  }

  return values
}

function findModelConfigOption(
  configOptions: SessionConfigOption[] | undefined,
): SelectConfigOption | undefined {
  return configOptions?.find((option): option is SelectConfigOption => option.type === 'select' && option.category === 'model')
    ?? configOptions?.find((option): option is SelectConfigOption => option.type === 'select' && option.id === 'model')
}

function isMethodNotFoundError(error: unknown): boolean {
  return error instanceof RequestError
    ? error.code === jsonRpcMethodNotFound
    : typeof error === 'object' && error !== null && 'code' in error && error.code === jsonRpcMethodNotFound
}

function parseLegacyModels(response: NewSessionResponse): undefined | { currentModelId?: string, models: ProbedAcpModel[] } {
  const parsed = safeParse(legacyModelsSchema, (response as Record<string, unknown>).models)
  if (!parsed.success) {
    return undefined
  }

  return {
    currentModelId: parsed.output.currentModelId ?? undefined,
    models: (parsed.output.availableModels ?? []).map(item => ({
      ...(item.description
        ? { description: item.description }
        : {}),
      id: item.modelId,
      ...(item.name
        ? { name: item.name }
        : {}),
    })),
  }
}

async function sendLegacySetModel(
  context: ClientContext,
  sessionId: string,
  modelId: string,
  availableModels: string[],
): Promise<void> {
  try {
    await context.request(legacySetModelMethod, { modelId, sessionId })
  }
  catch (error) {
    if (isMethodNotFoundError(error)) {
      throw new SessionConfigurationError(
        `The ACP agent does not support model selection (neither session configOptions nor ${legacySetModelMethod} is supported).`,
        { cause: error },
      )
    }

    const suffix = availableModels.length > 0
      ? ` Available models: ${availableModels.join(', ')}.`
      : ''
    throw new SessionConfigurationError(
      `Failed to set ACP model "${modelId}": ${errorMessageFrom(error) ?? 'Unknown error.'}${suffix}`,
      { cause: error },
    )
  }
}

async function sendSetConfigOption(
  context: ClientContext,
  sessionId: string,
  configId: string,
  value: AcpConfigOptionValue,
  availableValues?: string[],
): Promise<SessionConfigOption[]> {
  try {
    const response = await context.request(
      methods.agent.session.setConfigOption,
      typeof value === 'boolean'
        ? {
            configId,
            sessionId,
            type: 'boolean',
            value,
          }
        : { configId, sessionId, value },
    )
    return response.configOptions
  }
  catch (error) {
    if (isMethodNotFoundError(error)) {
      throw new SessionConfigurationError(
        `The ACP agent does not support session/set_config_option for "${configId}".`,
        { cause: error },
      )
    }

    const suffix = availableValues && availableValues.length > 0
      ? ` Available values: ${availableValues.join(', ')}.`
      : ''
    throw new SessionConfigurationError(
      `Failed to set ACP config option "${configId}" to ${JSON.stringify(value)}: ${errorMessageFrom(error) ?? 'Unknown error.'}${suffix}`,
      { cause: error },
    )
  }
}

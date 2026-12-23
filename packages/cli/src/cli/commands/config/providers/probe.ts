import type { ProbeOptions } from '../probe'

import { probeCommand } from '@alint-js/model-adapter-acp'
import { errorMessageFrom } from '@moeru/std/error'

import { probeModels } from '../../../provider-registry'
import { defineCommand } from '../../command'
import { formatAcpConfigOptionSummary, probeCommandOptions, resolveProbeTarget } from '../probe'

export const probe = defineCommand({
  async action(context, options: ProbeOptions) {
    let target
    try {
      target = await resolveProbeTarget(context.io, options, 'config providers probe')
    }
    catch (error) {
      context.io.stderr.write(`${errorMessageFrom(error) ?? 'Invalid probe options.'}\n`)
      return 2
    }

    try {
      if (target.kind === 'acp') {
        const capabilities = await probeCommand(target)
        const commandText = [target.command, ...target.args].join(' ')
        const lines = [
          `command: ${commandText}`,
          `models: ${capabilities.models.length}`,
        ]

        if (capabilities.currentModelId !== undefined) {
          lines.push(`currentModel: ${capabilities.currentModelId}`)
        }

        const configOptionSummaries = formatAcpConfigOptionSummary(capabilities)
        if (configOptionSummaries.length > 0) {
          lines.push(`configOptions: ${configOptionSummaries.join('; ')}`)
        }

        context.io.stdout.write(`${lines.join('\n')}\n`)
        return 0
      }

      const models = await probeModels(target.endpoint, target.headers)
      context.io.stdout.write(`endpoint: ${target.endpoint}\nmodels: ${models.length}\n`)
      return 0
    }
    catch (error) {
      context.io.stderr.write(`failed to probe provider: ${errorMessageFrom(error) ?? String(error)}\n`)
      return 2
    }
  },
  description: 'Probe provider reachability',
  name: 'probe',
  options: probeCommandOptions,
})

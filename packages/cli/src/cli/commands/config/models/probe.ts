import type { ProbeOptions } from '../probe'

import { probeCommand } from '@alint-js/model-adapter-acp'
import { errorMessageFrom } from '@moeru/std/error'

import { probeModels } from '../../../provider-registry'
import { defineCommand } from '../../command'
import { probeCommandOptions, resolveProbeTarget } from '../probe'

export const probe = defineCommand({
  async action(context, options: ProbeOptions) {
    let target
    try {
      target = await resolveProbeTarget(context.io, options, 'config models probe')
    }
    catch (error) {
      context.io.stderr.write(`${errorMessageFrom(error) ?? 'Invalid probe options.'}\n`)
      return 2
    }

    try {
      const models = target.kind === 'acp'
        ? (await probeCommand(target)).models.map(model => model.id)
        : await probeModels(target.endpoint, target.headers)
      context.io.stdout.write(`${models.join('\n')}${models.length > 0
        ? '\n'
        : ''}`)
      return 0
    }
    catch (error) {
      context.io.stderr.write(`failed to probe models: ${errorMessageFrom(error) ?? String(error)}\n`)
      return 2
    }
  },
  description: 'Probe OpenAI-compatible or ACP models',
  examples: [
    [
      '# Probe a provider endpoint and print available model ids',
      'alint config models probe --endpoint https://openrouter.ai/api/v1',
    ].join('\n'),
    [
      '# Probe an endpoint that requires an authorization header',
      'alint config models probe --endpoint https://api.example.com/v1 --provider-header "Authorization=Bearer $TOKEN"',
    ].join('\n'),
    [
      '# Probe an ACP CLI command or configured ACP provider',
      'alint config models probe --command agy --arg acp',
      'alint config models probe --provider codex',
    ].join('\n'),
  ],
  help: [
    'Probe an OpenAI-compatible models endpoint or ACP agent before saving it in setup config.',
    'For OpenAI-compatible providers, pass --endpoint (and optional --provider-header). For ACP agents, pass --command (with repeatable --arg) or --provider <id> to inspect models advertised by session/new.',
  ].join('\n\n'),
  name: 'probe',
  options: probeCommandOptions,
})

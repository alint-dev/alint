import type { RunResult } from '@alint-js/core'

import { formatJson } from './json'
import { formatRdjson } from './rdjson'
import { formatSarif } from './sarif'
import { formatStylish } from './stylish'

export interface FormatDiagnosticsOptions {
  color?: boolean
  cwd?: string
}

export type ReporterName = 'json' | 'rdjson' | 'sarif' | 'stylish'

export function formatDiagnostics(
  format: ReporterName,
  result: RunResult,
  options: FormatDiagnosticsOptions = {},
): string {
  if (format === 'json')
    return formatJson(result)

  if (format === 'rdjson')
    return formatRdjson(result, { cwd: options.cwd })

  if (format === 'sarif')
    return formatSarif(result, { cwd: options.cwd })

  if (format === 'stylish')
    return formatStylish(result, { color: options.color })

  throw new Error(`Unknown reporter "${format}".`)
}

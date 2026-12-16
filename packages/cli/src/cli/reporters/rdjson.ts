import type { Diagnostic, RunResult } from '@alint-js/core'

import { isAbsolute, relative } from 'pathe'

const alintSourceUrl = 'https://github.com/alint-dev/alint'

export interface FormatRdjsonOptions {
  cwd?: string
}

interface RdjsonCode {
  value: string
}

interface RdjsonDiagnostic {
  code: RdjsonCode
  location: RdjsonLocation
  message: string
  severity: 'ERROR' | 'WARNING'
}

interface RdjsonDocument {
  diagnostics: RdjsonDiagnostic[]
  source: {
    name: 'alint'
    url: string
  }
}

interface RdjsonLocation {
  path: string
  range?: RdjsonRange
}

interface RdjsonPosition {
  column?: number
  line: number
}

interface RdjsonRange {
  end?: RdjsonPosition
  start: RdjsonPosition
}

/** Formats diagnostics in Reviewdog Diagnostic Format (RDJSON). */
export function formatRdjson(result: Diagnostic[] | RunResult, options: FormatRdjsonOptions = {}): string {
  const diagnostics = Array.isArray(result)
    ? result
    : result.diagnostics
  const document: RdjsonDocument = {
    diagnostics: diagnostics.map(diagnostic => toRdjsonDiagnostic(diagnostic, options.cwd)),
    source: {
      name: 'alint',
      url: alintSourceUrl,
    },
  }

  return `${JSON.stringify(document, null, 2)}\n`
}

function normalizeReportPath(filePath: string, cwd?: string): string {
  const resolved = cwd !== undefined && isAbsolute(filePath)
    ? relative(cwd, filePath)
    : filePath

  return resolved.replaceAll('\\', '/').replace(/^\.\//, '')
}

function toRdjsonDiagnostic(diagnostic: Diagnostic, cwd?: string): RdjsonDiagnostic {
  const location: RdjsonLocation = {
    path: normalizeReportPath(diagnostic.filePath, cwd),
  }
  const range = toRdjsonRange(diagnostic.loc)

  if (range !== undefined) {
    location.range = range
  }

  return {
    code: {
      value: diagnostic.ruleId,
    },
    location,
    message: diagnostic.message,
    severity: diagnostic.severity === 'error'
      ? 'ERROR'
      : 'WARNING',
  }
}

function toRdjsonPosition(position: { column: number, line: number }): RdjsonPosition | undefined {
  if (!Number.isInteger(position.line) || position.line < 1) {
    return undefined
  }

  const normalized: RdjsonPosition = {
    line: position.line,
  }

  if (Number.isInteger(position.column) && position.column >= 1) {
    normalized.column = position.column
  }

  return normalized
}

function toRdjsonRange(loc: Diagnostic['loc']): RdjsonRange | undefined {
  if (loc === undefined) {
    return undefined
  }

  const start = toRdjsonPosition(loc.start)

  if (start === undefined) {
    return undefined
  }

  const range: RdjsonRange = { start }

  if (loc.end !== undefined) {
    const end = toRdjsonPosition(loc.end)

    if (end !== undefined && (end.line > start.line || (end.line === start.line && (end.column ?? 0) >= (start.column ?? 0)))) {
      range.end = end
    }
  }

  return range
}

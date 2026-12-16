import type { Diagnostic, RunResult } from '@alint-js/core'

import { isAbsolute, relative } from 'pathe'

import packageJson from '../../../package.json'

const sarifSchemaUrl = 'https://json.schemastore.org/sarif-2.1.0.json'
const alintInformationUri = 'https://github.com/alint-dev/alint'

export interface FormatSarifOptions {
  cwd?: string
  toolVersion?: string
}

interface SarifArtifactLocation {
  uri: string
}

interface SarifDocument {
  $schema: string
  runs: SarifRun[]
  version: '2.1.0'
}

interface SarifLocation {
  physicalLocation: {
    artifactLocation: SarifArtifactLocation
    region?: SarifRegion
  }
}

interface SarifRegion {
  endColumn?: number
  endLine?: number
  startColumn?: number
  startLine: number
}

interface SarifResult {
  level: 'error' | 'warning'
  locations: SarifLocation[]
  message: {
    text: string
  }
  ruleId: string
}

interface SarifRule {
  id: string
}

interface SarifRun {
  results: SarifResult[]
  tool: {
    driver: {
      informationUri: string
      name: 'alint'
      rules: SarifRule[]
      version: string
    }
  }
}

/** Formats diagnostics as SARIF v2.1.0 for GitHub Code Scanning and CI tools. */
export function formatSarif(result: Diagnostic[] | RunResult, options: FormatSarifOptions = {}): string {
  const diagnostics = Array.isArray(result)
    ? result
    : result.diagnostics
  const ruleIds = [
    ...new Set(diagnostics.map(diagnostic => diagnostic.ruleId)),
  ].sort()
  const document: SarifDocument = {
    $schema: sarifSchemaUrl,
    runs: [
      {
        results: diagnostics.map(diagnostic => toSarifResult(diagnostic, options.cwd)),
        tool: {
          driver: {
            informationUri: alintInformationUri,
            name: 'alint',
            rules: ruleIds.map(id => ({ id })),
            version: options.toolVersion ?? packageJson.version,
          },
        },
      },
    ],
    version: '2.1.0',
  }

  return `${JSON.stringify(document, null, 2)}\n`
}

function normalizeSarifUri(filePath: string, cwd?: string): string {
  const resolved = cwd !== undefined && isAbsolute(filePath)
    ? relative(cwd, filePath)
    : filePath

  return resolved.replaceAll('\\', '/').replace(/^\.\//, '')
}

function toSarifRegion(loc: Diagnostic['loc']): SarifRegion | undefined {
  if (loc === undefined || !Number.isInteger(loc.start.line) || loc.start.line < 1) {
    return undefined
  }

  const region: SarifRegion = {
    startLine: loc.start.line,
  }

  if (Number.isInteger(loc.start.column) && loc.start.column >= 1) {
    region.startColumn = loc.start.column
  }

  if (loc.end !== undefined && Number.isInteger(loc.end.line) && loc.end.line >= region.startLine) {
    region.endLine = loc.end.line

    if (
      Number.isInteger(loc.end.column)
      && loc.end.column >= 1
      && (loc.end.line > region.startLine || loc.end.column >= (region.startColumn ?? 1))
    ) {
      region.endColumn = loc.end.column
    }
  }

  return region
}

function toSarifResult(diagnostic: Diagnostic, cwd?: string): SarifResult {
  const physicalLocation: SarifLocation['physicalLocation'] = {
    artifactLocation: {
      uri: normalizeSarifUri(diagnostic.filePath, cwd),
    },
  }
  const region = toSarifRegion(diagnostic.loc)

  if (region !== undefined) {
    physicalLocation.region = region
  }

  return {
    level: diagnostic.severity === 'error'
      ? 'error'
      : 'warning',
    locations: [
      { physicalLocation },
    ],
    message: {
      text: diagnostic.message,
    },
    ruleId: diagnostic.ruleId,
  }
}

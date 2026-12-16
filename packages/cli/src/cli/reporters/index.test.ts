import type { Diagnostic, RunResult } from '@alint-js/core'

import { describe, expect, it } from 'vitest'

import { formatDiagnostics } from './index'
import { formatJson } from './json'
import { formatRdjson } from './rdjson'
import { formatSarif } from './sarif'
import { formatStylish } from './stylish'

function createDiagnostics(): Diagnostic[] {
  return [
    {
      filePath: 'src/a.ts',
      loc: {
        start: {
          column: 0,
          line: 2,
        },
      },
      message: 'Problem found',
      ruleId: 'local/demo',
      severity: 'warn',
    },
    {
      filePath: 'src/a.ts',
      loc: {
        start: {
          column: 4,
          line: 8,
        },
      },
      message: 'Another problem',
      ruleId: 'local/second',
      severity: 'error',
    },
    {
      filePath: 'src/b.ts',
      message: 'Missing location',
      ruleId: 'local/third',
      severity: 'warn',
    },
  ]
}

function createResult(): RunResult {
  return {
    diagnostics: createDiagnostics().map((diagnostic, index) => index === 0
      ? { ...diagnostic, cached: true }
      : diagnostic),
    execution: {
      cached: 214,
      cancelled: 0,
      completed: 1,
      failed: 0,
      planned: 215,
      queued: 0,
      running: 0,
      skipped: 0,
    },
    usage: {
      cached: {
        inputTokens: 30000,
        outputTokens: 13834,
        records: [],
        totalTokens: 43834,
      },
      inputTokens: 12,
      outputTokens: 5,
      records: [
        {
          inputTokens: 12,
          modelId: 'local:qwen-8b',
          outputTokens: 5,
          providerId: 'ollama',
          ruleId: 'local/demo',
          totalTokens: 17,
        },
      ],
      totalTokens: 17,
    },
  }
}

function stripAnsi(value: string): string {
  return value.replace(/\u001B\[[0-9;]*m/g, '')
}

describe('reporters', () => {
  it('formatJson returns pretty JSON with diagnostics and trailing newline', () => {
    expect(formatJson(createResult())).toBe(`${JSON.stringify(createResult(), null, 2)}\n`)
  })

  it('formatStylish groups diagnostics by file and includes location severity message and rule id', () => {
    expect(formatStylish(createDiagnostics())).toBe([
      'src/a.ts',
      '  2:0  warning  Problem found  local/demo',
      '  8:4  error  Another problem  local/second',
      '',
      'src/b.ts',
      '  0:0  warning  Missing location  local/third',
      '',
      '',
      '2 warn / 1 error',
      '',
    ].join('\n'))
  })

  it('formatStylish includes a token summary when given a run result', () => {
    expect(formatStylish(createResult())).toBe([
      'src/a.ts',
      '  2:0  warning  Problem found  local/demo',
      '  8:4  error  Another problem  local/second',
      '',
      'src/b.ts',
      '  0:0  warning  Missing location  local/third',
      '',
      '',
      '2 warn (1 cached) / 1 error | 17 tokens (43,834 cached) | 214/215 cached',
      '',
    ].join('\n'))
  })

  it('formatStylish colors severity file location and rule id when enabled', () => {
    const output = formatStylish(createDiagnostics(), { color: true })

    expect(stripAnsi(output)).toBe(formatStylish(createDiagnostics()))
    expect(output).toContain('\u001B[4m')
    expect(output).toContain('\u001B[2m')
    expect(output).toContain('\u001B[33mwarning')
    expect(output).toContain('\u001B[31merror')
  })

  it('formatStylish colors summary segments when enabled', () => {
    const output = formatStylish(createResult(), { color: true })

    expect(stripAnsi(output)).toBe(formatStylish(createResult()))
    expect(output).toContain('\u001B[33m2 warn')
    expect(output).toContain('\u001B[31m1 error')
    expect(output).toContain('\u001B[36m17 tokens')
  })

  it('formatStylish returns empty string when there are no diagnostics', () => {
    expect(formatStylish([])).toBe('')
  })

  it('formatStylish reports cached work when a run has no diagnostics', () => {
    expect(formatStylish({
      diagnostics: [],
      execution: {
        cached: 215,
        cancelled: 0,
        completed: 0,
        failed: 0,
        planned: 215,
        queued: 0,
        running: 0,
        skipped: 0,
      },
      usage: {
        cached: {
          inputTokens: 30000,
          outputTokens: 13834,
          records: [],
          totalTokens: 43834,
        },
        inputTokens: 0,
        outputTokens: 0,
        records: [],
        totalTokens: 0,
      },
    })).toBe('0 warn / 0 error | 0 tokens (43,834 cached) | 215/215 cached\n')
  })

  it('formatDiagnostics delegates to json, rdjson, sarif, and stylish reporters', () => {
    const diagnostics = createDiagnostics()
    const result = createResult()

    expect(formatDiagnostics('json', result)).toBe(formatJson(result))
    expect(formatDiagnostics('rdjson', result)).toBe(formatRdjson(result))
    expect(formatDiagnostics('sarif', result)).toBe(formatSarif(result))
    expect(formatDiagnostics('stylish', result)).toBe(formatStylish(result))
    expect(formatDiagnostics('stylish', result, { color: true })).toBe(formatStylish(result, { color: true }))
    expect(formatStylish(diagnostics)).toContain('2 warn / 1 error')
  })

  it('formatRdjson emits valid Reviewdog Diagnostic Format with relative paths and 1-based positions', () => {
    const diagnostics: Diagnostic[] = [
      {
        filePath: '/home/user/repo/src/a.ts',
        loc: {
          end: { column: 12, line: 2 },
          start: { column: 0, line: 2 },
        },
        message: 'Problem found',
        ruleId: 'local/demo',
        severity: 'warn',
      },
      {
        filePath: 'src\\sub\\b.ts',
        loc: {
          start: { column: 4, line: 8 },
        },
        message: 'Another problem',
        ruleId: 'local/second',
        severity: 'error',
      },
      {
        filePath: './src/c.ts',
        message: 'File-wide issue',
        ruleId: 'local/third',
        severity: 'warn',
      },
    ]

    const rendered = formatRdjson(diagnostics, { cwd: '/home/user/repo' })
    expect(rendered.endsWith('\n')).toBe(true)

    const parsed = JSON.parse(rendered) as {
      diagnostics: Array<Record<string, unknown>>
      source: { name: string, url: string }
    }
    expect(parsed.source).toEqual({
      name: 'alint',
      url: 'https://github.com/alint-dev/alint',
    })
    expect(parsed.diagnostics).toEqual([
      {
        code: { value: 'local/demo' },
        location: {
          path: 'src/a.ts',
          range: {
            end: { column: 12, line: 2 },
            start: { line: 2 },
          },
        },
        message: 'Problem found',
        severity: 'WARNING',
      },
      {
        code: { value: 'local/second' },
        location: {
          path: 'src/sub/b.ts',
          range: {
            start: { column: 4, line: 8 },
          },
        },
        message: 'Another problem',
        severity: 'ERROR',
      },
      {
        code: { value: 'local/third' },
        location: {
          path: 'src/c.ts',
        },
        message: 'File-wide issue',
        severity: 'WARNING',
      },
    ])
  })

  it('formatSarif emits SARIF v2.1.0 with deduplicated sorted rules and valid 1-based regions', () => {
    const diagnostics: Diagnostic[] = [
      {
        filePath: '/home/user/repo/src/a.ts',
        loc: {
          end: { column: 15, line: 4 },
          start: { column: 0, line: 2 },
        },
        message: 'Warn issue',
        ruleId: 'local/z-rule',
        severity: 'warn',
      },
      {
        filePath: 'src/a.ts',
        loc: {
          start: { column: 5, line: 8 },
        },
        message: 'Error issue',
        ruleId: 'local/a-rule',
        severity: 'error',
      },
      {
        filePath: './src/b.ts',
        message: 'File-wide issue',
        ruleId: 'local/a-rule',
        severity: 'warn',
      },
    ]

    const rendered = formatSarif(diagnostics, { cwd: '/home/user/repo', toolVersion: '0.9.1' })
    expect(rendered.endsWith('\n')).toBe(true)

    const parsed = JSON.parse(rendered) as {
      $schema: string
      runs: Array<{
        results: Array<Record<string, unknown>>
        tool: { driver: { informationUri: string, name: string, rules: Array<{ id: string }>, version: string } }
      }>
      version: string
    }
    expect(parsed.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json')
    expect(parsed.version).toBe('2.1.0')
    expect(parsed.runs).toHaveLength(1)
    expect(parsed.runs[0].tool.driver).toEqual({
      informationUri: 'https://github.com/alint-dev/alint',
      name: 'alint',
      rules: [
        { id: 'local/a-rule' },
        { id: 'local/z-rule' },
      ],
      version: '0.9.1',
    })
    expect(parsed.runs[0].results).toEqual([
      {
        level: 'warning',
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: 'src/a.ts' },
              region: { endColumn: 15, endLine: 4, startLine: 2 },
            },
          },
        ],
        message: { text: 'Warn issue' },
        ruleId: 'local/z-rule',
      },
      {
        level: 'error',
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: 'src/a.ts' },
              region: { startColumn: 5, startLine: 8 },
            },
          },
        ],
        message: { text: 'Error issue' },
        ruleId: 'local/a-rule',
      },
      {
        level: 'warning',
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: 'src/b.ts' },
            },
          },
        ],
        message: { text: 'File-wide issue' },
        ruleId: 'local/a-rule',
      },
    ])
  })

  it('formatDiagnostics rejects unknown reporter names at runtime', () => {
    expect(() => formatDiagnostics('unknown' as never, createResult())).toThrow('Unknown reporter "unknown".')
  })
})

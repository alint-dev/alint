import type { AgentTool } from '@alint-js/core/agent'

import type { SearchOptions } from './search'

import { relative } from 'node:path'

import { DEFAULT_IGNORE_PATTERNS, listFiles, resolveContainedDirectory, toStringArray } from './list'
import { readFile } from './read'
import { searchFiles, searchInFiles } from './search'

export type { ListFilesOptions } from './list'
export type { SearchOptions } from './search'
export { DEFAULT_IGNORE_PATTERNS, listFiles, readFile, searchFiles, searchInFiles, toStringArray }

export interface CreateToolsOptions {
  ignore?: readonly string[] | string
}

export function createTools(cwd: string, options: CreateToolsOptions = {}): AgentTool[] {
  const baseIgnore = options.ignore === undefined
    ? DEFAULT_IGNORE_PATTERNS
    : toStringArray(options.ignore)

  return [
    {
      description: 'Read a UTF-8 text file. The path may be relative to the project root or absolute.',
      execute: input => readFile(cwd, getStringProperty(input, 'path')),
      name: 'read_file',
      parameters: {
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
        },
        required: ['path'],
        type: 'object',
      },
    },
    {
      description: 'List files under a directory with optional glob patterns and ignore patterns.',
      execute: async (input) => {
        const listOptions = getListOptions(input, baseIgnore)
        const dir = resolveContainedDirectory(cwd, listOptions.directory)
        const files = await listFiles(dir, listOptions)

        return files.length > 0
          ? files.map(path => relative(cwd, path)).join('\n')
          : 'No files matched.'
      },
      name: 'list_files',
      parameters: fileSearchParameters(false),
    },
    {
      description: 'Search listed file paths by substring. Use search_in_files to search file contents.',
      execute: async (input) => {
        const query = getRequiredStringProperty(input, 'query')
        const result = await searchFiles(cwd, query, getListOptions(input, baseIgnore))
        return result || `No file paths matched "${query}".`
      },
      name: 'search_files',
      parameters: fileSearchParameters(true),
    },
    {
      description: 'Search file contents by literal substring and return path:line snippets.',
      execute: async (input) => {
        const query = getRequiredStringProperty(input, 'query')
        const result = await searchInFiles(cwd, query, getListOptions(input, baseIgnore))
        return result || `No matches found for "${query}".`
      },
      name: 'search_in_files',
      parameters: fileSearchParameters(true),
    },
  ]
}

function fileSearchParameters(requiresQuery: boolean): Record<string, unknown> {
  const properties = {
    directory: {
      ...nullableStringSchema(),
      description: 'Optional directory relative to the project root to scope the operation, or null for the project root.',
    },
    ignore: {
      ...stringOrStringArraySchema(),
      description: 'Optional relative glob patterns (e.g. ["**/testdata/**"]) to exclude, or null.',
    },
    patterns: {
      ...stringOrStringArraySchema(),
      description: 'Optional relative glob patterns (e.g. ["**/*.go"]) to include, or null to include all files.',
    },
    ...(requiresQuery
      ? {
          query: {
            description: 'Literal substring to search for.',
            type: 'string',
          },
        }
      : {}),
  }

  return {
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
    type: 'object',
  }
}

function getListOptions(input: unknown, baseIgnore: readonly string[]): SearchOptions {
  return {
    directory: getStringProperty(input, 'directory'),
    ignore: [
      ...baseIgnore,
      ...toStringArray(getStringOrStringArrayProperty(input, 'ignore')),
    ],
    patterns: getStringOrStringArrayProperty(input, 'patterns'),
  }
}

function getRequiredStringProperty(input: unknown, key: string): string {
  const value = getStringProperty(input, key)

  if (value === undefined) {
    throw new TypeError(`Expected tool input property "${key}" to be a string`)
  }

  return value
}

function getStringOrStringArrayProperty(input: unknown, key: string): readonly string[] | string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }

  const value = (input as Record<string, unknown>)[key]

  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
          return parsed
        }
      }
      catch {
        // Fall through to treat as a literal glob pattern.
      }
    }
    return value
  }

  return Array.isArray(value) && value.every(item => typeof item === 'string')
    ? value
    : undefined
}

function getStringProperty(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }

  const value = (input as Record<string, unknown>)[key]

  return typeof value === 'string'
    ? value
    : undefined
}

function nullableStringSchema(): Record<string, unknown> {
  return {
    anyOf: [
      { type: 'string' },
      { type: 'null' },
    ],
  }
}

function stringOrStringArraySchema(): Record<string, unknown> {
  return {
    anyOf: [
      { type: 'string' },
      {
        items: { type: 'string' },
        type: 'array',
      },
      { type: 'null' },
    ],
  }
}

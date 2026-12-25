import type { AgentTool } from '@alint-js/core/agent'

import type { IgnoreOptions } from './ignore'

import { DEFAULT_FIND_LIMIT, findFiles } from './find'
import { DEFAULT_GREP_LIMIT, grepFiles } from './grep'
import { DEFAULT_LS_LIMIT, listDirectory } from './ls'
import { readFile } from './read'
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, GREP_MAX_LINE_LENGTH } from './truncate'

export type { FindOptions } from './find'
export { DEFAULT_FIND_LIMIT, findFiles } from './find'
export type { GrepOptions } from './grep'
export { DEFAULT_GREP_LIMIT, DEFAULT_MAX_SEARCH_BYTES_PER_FILE, grepFiles } from './grep'
export type { IgnoreMatcher, IgnoreOptions, ResolveContainedPathOptions } from './ignore'
export {
  BINARY_SNIFF_BYTES,
  createIgnoreMatcher,
  DEFAULT_IGNORE_PATTERNS,
  isBinaryBuffer,
  resolveContainedDirectory,
  resolveContainedPath,
  resolveEffectiveIgnorePatterns,
  toStringArray,
} from './ignore'
export type { ListFilesOptions, WalkFilesOptions } from './list'
export { listFiles, walkFiles } from './list'
export type { LsOptions } from './ls'
export { DEFAULT_LS_LIMIT, listDirectory } from './ls'
export type { ReadFileOptions } from './read'
export { readFile } from './read'
export type { TruncationOptions, TruncationResult } from './truncate'
export {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  GREP_MAX_LINE_LENGTH,
  sliceHead,
  truncateHead,
  truncateLine,
} from './truncate'

export interface CreateToolsOptions extends IgnoreOptions {
  /** Prefix lines returned by `read` with 1-based line numbers (`N | ...`). */
  lineNumbers?: boolean
  /** Maximum file size in bytes that `grep` inspects before skipping (default: 512KB). */
  maxSearchBytesPerFile?: number
}

export function createTools(cwd: string, options: CreateToolsOptions = {}): AgentTool[] {
  const ignoreOptions: IgnoreOptions = {
    extraIgnore: options.extraIgnore,
    gitignore: options.gitignore,
    ignore: options.ignore,
  }

  return [
    {
      description: `Read the contents of a UTF-8 text file within the project root. Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files.`,
      execute: input => readFile(cwd, getStringProperty(input, 'path'), {
        ...ignoreOptions,
        limit: getNumberProperty(input, 'limit'),
        lineNumbers: options.lineNumbers,
        offset: getNumberProperty(input, 'offset'),
      }),
      name: 'read',
      parameters: strictObjectSchema({
        limit: {
          ...nullableIntegerSchema(),
          description: 'Optional maximum number of lines to read, or null.',
        },
        offset: {
          ...nullableIntegerSchema(),
          description: 'Optional 1-indexed line number to start reading from, or null.',
        },
        path: {
          description: 'Path to the file to read (relative to the project root).',
          type: 'string',
        },
      }),
    },
    {
      description: `Search file contents for a pattern within the project root. Returns repo-relative path:line snippets (and path-line- context lines). Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_GREP_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
      execute: input => grepFiles(cwd, getRequiredStringProperty(input, 'pattern'), {
        ...ignoreOptions,
        context: getNumberProperty(input, 'context'),
        glob: getStringProperty(input, 'glob'),
        ignoreCase: getBooleanProperty(input, 'ignoreCase'),
        limit: getNumberProperty(input, 'limit'),
        literal: getBooleanProperty(input, 'literal'),
        maxSearchBytesPerFile: options.maxSearchBytesPerFile,
        path: getStringProperty(input, 'path'),
      }),
      name: 'grep',
      parameters: strictObjectSchema({
        context: {
          ...nullableIntegerSchema(),
          description: 'Optional number of context lines before and after each match, or null (default: 0).',
        },
        glob: {
          ...nullableStringSchema(),
          description: 'Optional relative glob pattern to filter files (e.g. "src/**/*.ts" or "*.ts"), or null.',
        },
        ignoreCase: {
          ...nullableBooleanSchema(),
          description: 'Optional case-insensitive search toggle, or null (default: false).',
        },
        limit: {
          ...nullableIntegerSchema(),
          description: `Optional maximum number of matches to return, or null (default: ${DEFAULT_GREP_LIMIT}).`,
        },
        literal: {
          ...nullableBooleanSchema(),
          description: 'Optional toggle to treat pattern as a literal substring instead of regex, or null (default: false).',
        },
        path: {
          ...nullableStringSchema(),
          description: 'Optional directory or file relative to the project root to search, or null for the project root.',
        },
        pattern: {
          description: 'Search pattern (regular expression or literal substring).',
          type: 'string',
        },
      }),
    },
    {
      description: `Find files by glob pattern within the project root. Returns repo-relative file paths. Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_FIND_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
      execute: input => findFiles(cwd, getRequiredStringProperty(input, 'pattern'), {
        ...ignoreOptions,
        limit: getNumberProperty(input, 'limit'),
        path: getStringProperty(input, 'path'),
      }),
      name: 'find',
      parameters: strictObjectSchema({
        limit: {
          ...nullableIntegerSchema(),
          description: `Optional maximum number of results to return, or null (default: ${DEFAULT_FIND_LIMIT}).`,
        },
        path: {
          ...nullableStringSchema(),
          description: 'Optional directory relative to the project root to search in, or null for the project root.',
        },
        pattern: {
          description: 'Relative glob pattern (e.g. "src/**/*.ts" or "*.ts").',
          type: 'string',
        },
      }),
    },
    {
      description: `List directory contents within the project root. Returns entries sorted alphabetically with "/" suffix for directories. Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_LS_LIMIT} entries or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
      execute: input => listDirectory(cwd, {
        ...ignoreOptions,
        limit: getNumberProperty(input, 'limit'),
        path: getStringProperty(input, 'path'),
      }),
      name: 'ls',
      parameters: strictObjectSchema({
        limit: {
          ...nullableIntegerSchema(),
          description: `Optional maximum number of entries to return, or null (default: ${DEFAULT_LS_LIMIT}).`,
        },
        path: {
          ...nullableStringSchema(),
          description: 'Optional directory relative to the project root to list, or null for the project root.',
        },
      }),
    },
  ]
}

function getBooleanProperty(input: unknown, key: string): boolean | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }

  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'boolean'
    ? value
    : undefined
}

function getNumberProperty(input: unknown, key: string): number | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }

  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined
}

function getRequiredStringProperty(input: unknown, key: string): string {
  const value = getStringProperty(input, key)

  if (value === undefined) {
    throw new TypeError(`Expected tool input property "${key}" to be a string`)
  }

  return value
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

function nullableBooleanSchema(): Record<string, unknown> {
  return {
    anyOf: [
      { type: 'boolean' },
      { type: 'null' },
    ],
  }
}

function nullableIntegerSchema(): Record<string, unknown> {
  return {
    anyOf: [
      { type: 'integer' },
      { type: 'null' },
    ],
  }
}

function nullableStringSchema(): Record<string, unknown> {
  return {
    anyOf: [
      { type: 'string' },
      { type: 'null' },
    ],
  }
}

function strictObjectSchema(properties: Record<string, unknown>): Record<string, unknown> {
  return {
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
    type: 'object',
  }
}

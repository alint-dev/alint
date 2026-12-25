import type { AgentTool } from '@alint-js/core/agent'

import type { IgnoreOptions } from './ignore'

import { defineTool } from '@alint-js/core/agent'
import { toolParametersFromSchema } from '@alint-js/core/structured-output'
import { boolean, description, integer, nullish, number, object, parse, pipe, string } from 'valibot'

import { DEFAULT_FIND_LIMIT, findFiles } from './find'
import { DEFAULT_GREP_LIMIT, grepFiles } from './grep'
import { DEFAULT_LS_LIMIT, listDirectory } from './ls'
import { readFile } from './read'
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, GREP_MAX_LINE_LENGTH } from './truncate'

export type { FindOptions } from './find'
export { DEFAULT_FIND_LIMIT, findFiles } from './find'
export type { GrepOptions } from './grep'
export { DEFAULT_GREP_LIMIT, DEFAULT_MAX_SEARCH_BYTES_PER_FILE, grepFiles } from './grep'
export type { IgnoreMatcher, IgnoreOptions } from './ignore'
export {
  BINARY_SNIFF_BYTES,
  createIgnoreMatcher,
  DEFAULT_IGNORE_PATTERNS,
  isBinaryBuffer,
  resolveContainedDirectory,
  resolveContainedPath,
  toStringArray,
} from './ignore'
export type { ListFilesOptions, WalkFilesOptions } from './list'
export { listFiles, walkFiles } from './list'
export type { LsOptions } from './ls'
export { DEFAULT_LS_LIMIT, listDirectory } from './ls'
export type { ReadFileOptions } from './read'
export { readFile } from './read'
export {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  GREP_MAX_LINE_LENGTH,
  truncateLine,
} from './truncate'

export interface CreateToolsOptions extends IgnoreOptions {
  /** Prefix lines returned by `read` with 1-based line numbers (`N | ...`). */
  lineNumbers?: boolean
  /** Maximum file size in bytes that `grep` inspects before skipping (default: 512KB). */
  maxSearchBytesPerFile?: number
}

const nullableInt = (desc: string) => pipe(nullish(pipe(number(), integer())), description(desc))
const nullableStr = (desc: string) => pipe(nullish(string()), description(desc))
const nullableBool = (desc: string) => pipe(nullish(boolean()), description(desc))

const readSchema = object({
  limit: nullableInt('Optional maximum number of lines to read, or null.'),
  offset: nullableInt('Optional 1-indexed line number to start reading from, or null.'),
  path: pipe(string(), description('Path to the file to read (relative to the project root).')),
})

const grepSchema = object({
  context: nullableInt('Optional number of context lines before and after each match, or null (default: 0).'),
  glob: nullableStr('Optional relative glob pattern to filter files (e.g. "src/**/*.ts" or "*.ts"), or null.'),
  ignoreCase: nullableBool('Optional case-insensitive search toggle, or null (default: false).'),
  limit: nullableInt(`Optional maximum number of matches to return, or null (default: ${DEFAULT_GREP_LIMIT}).`),
  literal: nullableBool('Optional toggle to treat pattern as a literal substring instead of regex, or null (default: false).'),
  path: nullableStr('Optional directory or file relative to the project root to search, or null for the project root.'),
  pattern: pipe(string(), description('Search pattern (regular expression or literal substring).')),
})

const findSchema = object({
  limit: nullableInt(`Optional maximum number of results to return, or null (default: ${DEFAULT_FIND_LIMIT}).`),
  path: nullableStr('Optional directory relative to the project root to search in, or null for the project root.'),
  pattern: pipe(string(), description('Relative glob pattern (e.g. "src/**/*.ts" or "*.ts").')),
})

const lsSchema = object({
  limit: nullableInt(`Optional maximum number of entries to return, or null (default: ${DEFAULT_LS_LIMIT}).`),
  path: nullableStr('Optional directory relative to the project root to list, or null for the project root.'),
})

export function createTools(cwd: string, options: CreateToolsOptions = {}): AgentTool[] {
  const ignoreOptions: IgnoreOptions = {
    extraIgnore: options.extraIgnore,
    gitignore: options.gitignore,
    ignore: options.ignore,
  }

  return [
    defineTool({
      description: `Read the contents of a UTF-8 text file within the project root. Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files.`,
      execute: (input) => {
        const parsed = parse(readSchema, input)
        return readFile(cwd, parsed.path, {
          ...ignoreOptions,
          limit: parsed.limit ?? undefined,
          lineNumbers: options.lineNumbers,
          offset: parsed.offset ?? undefined,
        })
      },
      name: 'read',
      parameters: {
        ...toolParametersFromSchema(readSchema),
      },
    }),
    defineTool({
      description: `Search file contents for a pattern within the project root. Returns repo-relative path:line snippets (and path-line- context lines). Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_GREP_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
      execute: (input) => {
        const parsed = parse(grepSchema, input)
        return grepFiles(cwd, parsed.pattern, {
          ...ignoreOptions,
          context: parsed.context ?? undefined,
          glob: parsed.glob ?? undefined,
          ignoreCase: parsed.ignoreCase ?? undefined,
          limit: parsed.limit ?? undefined,
          literal: parsed.literal ?? undefined,
          maxSearchBytesPerFile: options.maxSearchBytesPerFile,
          path: parsed.path ?? undefined,
        })
      },
      name: 'grep',
      parameters: {
        ...toolParametersFromSchema(grepSchema),
      },
    }),
    defineTool({
      description: `Find files by glob pattern within the project root. Returns repo-relative file paths. Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_FIND_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
      execute: (input) => {
        const parsed = parse(findSchema, input)
        return findFiles(cwd, parsed.pattern, {
          ...ignoreOptions,
          limit: parsed.limit ?? undefined,
          path: parsed.path ?? undefined,
        })
      },
      name: 'find',
      parameters: {
        ...toolParametersFromSchema(findSchema),
      },
    }),
    defineTool({
      description: `List directory contents within the project root. Returns entries sorted alphabetically with "/" suffix for directories. Respects .gitignore and project ignores. Output is truncated to ${DEFAULT_LS_LIMIT} entries or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
      execute: (input) => {
        const parsed = parse(lsSchema, input)
        return listDirectory(cwd, {
          ...ignoreOptions,
          limit: parsed.limit ?? undefined,
          path: parsed.path ?? undefined,
        })
      },
      name: 'ls',
      parameters: {
        ...toolParametersFromSchema(lsSchema),
      },
    }),
  ]
}

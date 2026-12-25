import type { IgnoreMatcher, IgnoreOptions } from './ignore'

import { opendir } from 'node:fs/promises'
import { relative, resolve } from 'node:path'

import { minimatch } from 'minimatch'

import {
  assertRelativePatterns,
  createIgnoreMatcher,
  DEFAULT_IGNORE_PATTERNS,
  resolveContainedDirectory,
  toPosixPath,
  toStringArray,
} from './ignore'

const maxListedFiles = 160
// NOTICE: Matches packages/cli/src/cli/commands/lint/discovery.ts to amortize directory syscalls
// while keeping memory bounded per open directory.
const directoryBufferSize = 256
const minimatchOptions = { dot: true }

export interface ListFilesOptions extends IgnoreOptions {
  /** Base root used to evaluate `.gitignore` and relative ignore globs when walking a subdirectory. */
  cwd?: string
  limit?: number
  patterns?: readonly string[] | string
}

export interface WalkFilesOptions extends IgnoreOptions {
  /** Project root used for ignore matching. Defaults to the walked directory. */
  cwd?: string
  matcher?: IgnoreMatcher
}

export { DEFAULT_IGNORE_PATTERNS, resolveContainedDirectory, toStringArray }

/**
 * Lists files under `root` matching optional relative glob `patterns`, pruning ignored
 * directories (`.gitignore` + `ignore`/`extraIgnore`) before recursing and skipping symlinks.
 */
export async function listFiles(root: string, options: ListFilesOptions = {}): Promise<string[]> {
  // Validate patterns before walking so absolute or parent-traversing globs fail fast.
  const patterns = assertRelativePatterns(options.patterns)
  const searchRoot = resolve(root)
  const limit = options.limit === undefined
    ? maxListedFiles
    : Math.max(0, Math.floor(options.limit))
  const results: string[] = []

  if (limit === 0) {
    return results
  }

  try {
    for await (const filePath of walkFiles(searchRoot, options)) {
      const rel = toPosixPath(relative(searchRoot, filePath))
      if (!matchesPatterns(rel, patterns)) {
        continue
      }

      results.push(filePath)
      if (results.length >= limit) {
        break
      }
    }
  }
  catch {
    return results
  }

  return results
}

/**
 * Matches a POSIX relative path against one or more glob patterns (supporting `!` negations).
 * Patterns without `/` match basenames at any depth (matching `pi-agent`'s `fd` / `rg --glob` rules).
 */
export function matchesGlobPattern(relativePosixPath: string, rawPattern: string, ignoreCase = false): boolean {
  const normalized = normalizeGlobPattern(rawPattern)
  const opts = {
    ...minimatchOptions,
    matchBase: !normalized.includes('/'),
    nocase: ignoreCase,
  }

  return minimatch(relativePosixPath, normalized, opts)
}

export function normalizeGlobPattern(rawPattern: string): string {
  const withoutLeadingDotSlash = rawPattern.replace(/^(?:\.\/)+/, '')
  return withoutLeadingDotSlash.replace(/\\/g, '/')
}

/**
 * Streams regular files under `root` in deterministic alphabetical directory order, pruning
 * ignored directories before descending and never following symlinks.
 */
export async function* walkFiles(root: string, options: WalkFilesOptions = {}): AsyncGenerator<string> {
  const walkRoot = resolve(root)
  const ignoreRoot = options.cwd
    ? resolve(options.cwd)
    : walkRoot
  const matcher = options.matcher ?? createIgnoreMatcher(ignoreRoot, options)
  const pendingDirectories = [walkRoot]

  while (pendingDirectories.length > 0) {
    const currentDirectory = pendingDirectories.pop()
    if (currentDirectory === undefined) {
      continue
    }

    let entries: Array<{ isDirectory: boolean, isFile: boolean, name: string }>
    try {
      entries = []
      const dir = await opendir(currentDirectory, { bufferSize: directoryBufferSize })
      for await (const entry of dir) {
        // Never follow symbolic links during tree walks.
        if (entry.isSymbolicLink()) {
          continue
        }

        if (entry.isDirectory() || entry.isFile()) {
          entries.push({
            isDirectory: entry.isDirectory(),
            isFile: entry.isFile(),
            name: entry.name,
          })
        }
      }
    }
    catch {
      continue
    }

    entries.sort((left, right) => left.name.localeCompare(right.name))

    const childDirectories: string[] = []

    for (const entry of entries) {
      const fullPath = resolve(currentDirectory, entry.name)

      if (entry.isDirectory) {
        if (!await matcher.isIgnoredDirectory(fullPath)) {
          childDirectories.push(fullPath)
        }
        continue
      }

      if (entry.isFile) {
        if (!await matcher.isIgnoredFile(fullPath)) {
          yield fullPath
        }
      }
    }

    for (let index = childDirectories.length - 1; index >= 0; index--) {
      pendingDirectories.push(childDirectories[index])
    }
  }
}

function matchesPatterns(relativePosixPath: string, patterns: readonly string[]): boolean {
  const positive: string[] = []
  const negative: string[] = []

  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      negative.push(pattern.slice(1))
    }
    else {
      positive.push(pattern)
    }
  }

  const included = positive.length === 0
    || positive.some(pattern => matchesGlobPattern(relativePosixPath, pattern))

  if (!included) {
    return false
  }

  return !negative.some(pattern => matchesGlobPattern(relativePosixPath, pattern))
}

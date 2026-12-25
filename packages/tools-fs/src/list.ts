import type { IgnoreMatcher, IgnoreOptions } from './ignore'

import { opendir } from 'node:fs/promises'

import { minimatch } from 'minimatch'
import { relative, resolve } from 'pathe'

import { assertRelativePattern, createIgnoreMatcher, toStringArray } from './ignore'

const maxListedFiles = 160
const directoryBufferSize = 256

export interface ListFilesOptions extends IgnoreOptions {
  cwd?: string
  limit?: number
  patterns?: readonly string[] | string
}

export interface WalkFilesOptions extends IgnoreOptions {
  cwd?: string
  matcher?: IgnoreMatcher
}

export async function listFiles(root: string, options: ListFilesOptions = {}): Promise<string[]> {
  const patterns = options.patterns === undefined
    ? ['**/*']
    : toStringArray(options.patterns)
  for (const pattern of patterns)
    assertRelativePattern(pattern)

  const searchRoot = resolve(root)
  const limit = options.limit === undefined
    ? maxListedFiles
    : Math.max(0, Math.floor(options.limit))
  const results: string[] = []
  if (limit === 0)
    return results

  const positive = patterns.filter(p => !p.startsWith('!'))
  const negative = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1))

  for await (const filePath of walkFiles(searchRoot, options)) {
    const rel = relative(searchRoot, filePath)
    if (positive.length > 0 && !positive.some(p => matchesGlobPattern(rel, p)))
      continue
    if (negative.some(p => matchesGlobPattern(rel, p)))
      continue

    results.push(filePath)
    if (results.length >= limit)
      break
  }

  return results
}

export function matchesGlobPattern(relativePath: string, rawPattern: string, ignoreCase = false): boolean {
  const normalized = rawPattern.replace(/^(?:\.\/)+/, '').replace(/\\/g, '/')
  return minimatch(relativePath, normalized, {
    dot: true,
    matchBase: !normalized.includes('/'),
    nocase: ignoreCase,
  })
}

/** Streams regular files in alphabetical order, pruning ignored dirs and skipping symlinks. */
export async function* walkFiles(root: string, options: WalkFilesOptions = {}): AsyncGenerator<string> {
  const walkRoot = resolve(root)
  const matcher = options.matcher ?? createIgnoreMatcher(options.cwd ?? walkRoot, options)
  const pending = [walkRoot]

  while (pending.length > 0) {
    const dir = pending.pop()!
    const entries: Array<{ isDir: boolean, isFile: boolean, name: string }> = []

    try {
      for await (const entry of await opendir(dir, { bufferSize: directoryBufferSize })) {
        if (!entry.isSymbolicLink() && (entry.isDirectory() || entry.isFile())) {
          entries.push({
            isDir: entry.isDirectory(),
            isFile: entry.isFile(),
            name: entry.name,
          })
        }
      }
    }
    catch {
      continue
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))
    const subdirs: string[] = []

    for (const entry of entries) {
      const fullPath = resolve(dir, entry.name)
      if (entry.isDir) {
        if (!await matcher.isIgnoredDirectory(fullPath))
          subdirs.push(fullPath)
      }
      else if (entry.isFile && !await matcher.isIgnoredFile(fullPath)) {
        yield fullPath
      }
    }

    for (let i = subdirs.length - 1; i >= 0; i--)
      pending.push(subdirs[i])
  }
}

// NOTICE: Glob matching, result limit detection, and notices follow pi-mono's find tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/find.ts#L1-L382

import type { IgnoreOptions } from './ignore'

import { Buffer } from 'node:buffer'
import { stat } from 'node:fs/promises'

import { join, relative } from 'pathe'

import { assertRelativePattern, createIgnoreMatcher, resolveContainedPath } from './ignore'
import { matchesGlobPattern, walkFiles } from './list'
import { appendNotices, DEFAULT_MAX_BYTES, formatSize } from './truncate'

export const DEFAULT_FIND_LIMIT = 1000

export interface FindOptions extends IgnoreOptions {
  limit?: number
  maxBytes?: number
  path?: string
}

export async function findFiles(cwd: string, pattern: string, options: FindOptions = {}): Promise<string> {
  if (!pattern)
    throw new TypeError('Expected non-empty glob pattern')

  assertRelativePattern(pattern)
  const { candidate: searchPath, realPath } = await resolveContainedPath(cwd, options.path, 'Directory')
  if (!(await stat(searchPath)).isDirectory())
    throw new Error(`Not a directory: ${relative(cwd, searchPath) || '.'}`)

  const matcher = createIgnoreMatcher(cwd, options)
  if (await matcher.isIgnoredDirectory(searchPath) || (realPath !== searchPath && await matcher.isIgnoredDirectory(realPath)))
    return 'No files found matching pattern'

  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_FIND_LIMIT))
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const ignoreCase = pattern === pattern.toLowerCase()
  const negated = pattern.startsWith('!')
  const rawPattern = negated
    ? pattern.slice(1)
    : pattern

  const results: string[] = []
  let outputBytes = 0
  let count = 0
  let limitReached = false
  let byteLimitReached = false

  for await (const filePath of walkFiles(realPath, { cwd, matcher })) {
    const relFromSearch = relative(realPath, filePath)
    const displayFullPath = join(searchPath, relFromSearch)
    if (realPath !== searchPath && await matcher.isIgnoredFile(displayFullPath))
      continue

    const matched = matchesGlobPattern(relFromSearch, rawPattern, ignoreCase)
    if (negated
      ? matched
      : !matched) {
      continue
    }
    if (count >= limit) {
      limitReached = true
      break
    }

    const relToRoot = relative(cwd, displayFullPath)
    const added = Buffer.byteLength(relToRoot, 'utf8') + (results.length > 0
      ? 1
      : 0)
    if (outputBytes + added > maxBytes) {
      byteLimitReached = true
      break
    }

    count++
    results.push(relToRoot)
    outputBytes += added
  }

  if (count === 0 && !byteLimitReached)
    return 'No files found matching pattern'

  const notices: string[] = []
  if (limitReached)
    notices.push(`${limit} results limit reached. Use limit=${limit * 2} for more, or refine pattern`)
  if (byteLimitReached)
    notices.push(`${formatSize(maxBytes)} limit reached`)

  return appendNotices(results.join('\n'), notices)
}

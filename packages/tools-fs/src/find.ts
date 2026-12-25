// NOTICE: Glob matching, result limit detection (`limit + 1`), and byte truncation notices
// are aligned with pi-mono's find tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/find.ts#L1-L382

import type { IgnoreOptions } from './ignore'

import { Buffer } from 'node:buffer'
import { stat } from 'node:fs/promises'
import { relative } from 'node:path'

import {
  assertRelativePattern,
  createIgnoreMatcher,
  resolveContainedPath,
  toPosixPath,
} from './ignore'
import { matchesGlobPattern, walkFiles } from './list'
import { DEFAULT_MAX_BYTES, formatSize, truncateHead } from './truncate'

export const DEFAULT_FIND_LIMIT = 1000

export interface FindOptions extends IgnoreOptions {
  /** Maximum number of results (default: 1000). */
  limit?: number
  /** Maximum output bytes before truncating (default: 50KB). */
  maxBytes?: number
  /** Directory to search relative to project root (default: `.`). */
  path?: string
}

export async function findFiles(cwd: string, pattern: string, options: FindOptions = {}): Promise<string> {
  if (!pattern) {
    throw new TypeError('Expected non-empty glob pattern')
  }

  assertRelativePattern(pattern)

  const { candidate: searchPath } = await resolveContainedPath(cwd, options.path, { label: 'Directory' })
  const info = await stat(searchPath)
  if (!info.isDirectory()) {
    throw new Error(`Not a directory: ${toPosixPath(relative(cwd, searchPath)) || '.'}`)
  }

  const matcher = createIgnoreMatcher(cwd, options)
  if (await matcher.isIgnoredDirectory(searchPath)) {
    return 'No files found matching pattern'
  }

  const effectiveLimit = Math.max(1, Math.floor(options.limit ?? DEFAULT_FIND_LIMIT))
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const ignoreCase = pattern === pattern.toLowerCase()
  const negated = pattern.startsWith('!')
  const rawPattern = negated
    ? pattern.slice(1)
    : pattern

  const storedResults: string[] = []
  let resultCount = 0
  let outputBytes = 0
  let resultLimitReached = false

  for await (const filePath of walkFiles(searchPath, { cwd, matcher })) {
    const relToSearch = toPosixPath(relative(searchPath, filePath))
    const matched = matchesGlobPattern(relToSearch, rawPattern, ignoreCase)
    if (negated
      ? matched
      : !matched) {
      continue
    }

    if (resultCount >= effectiveLimit) {
      resultLimitReached = true
      break
    }

    // Report paths relative to project root so agents can pass them straight to `read`.
    const relToRoot = toPosixPath(relative(cwd, filePath))
    resultCount++
    if (outputBytes - 1 <= maxBytes) {
      storedResults.push(relToRoot)
    }
    outputBytes += Buffer.byteLength(relToRoot, 'utf8') + 1
  }

  if (resultCount === 0) {
    return 'No files found matching pattern'
  }

  const truncation = {
    ...truncateHead(storedResults.join('\n'), {
      maxBytes,
      maxLines: Number.MAX_SAFE_INTEGER,
    }),
    totalBytes: Math.max(0, outputBytes - 1),
    totalLines: resultCount,
  }

  let output = truncation.content
  const notices: string[] = []

  if (resultLimitReached) {
    notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`)
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(maxBytes)} limit reached`)
  }

  if (notices.length > 0) {
    output += `\n\n[${notices.join('. ')}]`
  }

  return output
}

// NOTICE: Directory listing format (alphabetical case-insensitive sort, `/` suffix for
// directories, `(empty directory)` fallback, and limit/byte notices) is aligned with
// pi-mono's ls tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/ls.ts#L1-L188

import type { IgnoreOptions } from './ignore'

import { lstat, readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { createIgnoreMatcher, resolveContainedPath, toPosixPath } from './ignore'
import { DEFAULT_MAX_BYTES, formatSize, truncateHead } from './truncate'

export const DEFAULT_LS_LIMIT = 500

export interface LsOptions extends IgnoreOptions {
  /** Maximum number of entries to return (default: 500). */
  limit?: number
  /** Maximum output bytes before truncating (default: 50KB). */
  maxBytes?: number
  /** Directory path relative to project root (default: `.`). */
  path?: string
}

export async function listDirectory(cwd: string, options: LsOptions = {}): Promise<string> {
  const { candidate: dirPath } = await resolveContainedPath(cwd, options.path, { label: 'Directory' })
  const displayPath = toPosixPath(relative(cwd, dirPath)) || '.'
  const dirStat = await stat(dirPath)

  if (!dirStat.isDirectory()) {
    throw new Error(`Not a directory: ${displayPath}`)
  }

  const matcher = createIgnoreMatcher(cwd, options)
  if (await matcher.isIgnoredDirectory(dirPath)) {
    return '(empty directory)'
  }

  const effectiveLimit = Math.max(1, Math.floor(options.limit ?? DEFAULT_LS_LIMIT))
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const entries = await readdir(dirPath)
  entries.sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()))

  const results: string[] = []
  let entryLimitReached = false

  for (const entry of entries) {
    const fullPath = join(dirPath, entry)
    let entryStat
    try {
      entryStat = await lstat(fullPath)
    }
    catch {
      continue
    }

    if (entryStat.isSymbolicLink()) {
      continue
    }

    const isDirectory = entryStat.isDirectory()
    const ignored = isDirectory
      ? await matcher.isIgnoredDirectory(fullPath)
      : await matcher.isIgnoredFile(fullPath)

    if (ignored) {
      continue
    }

    if (results.length >= effectiveLimit) {
      entryLimitReached = true
      break
    }

    results.push(isDirectory
      ? `${entry}/`
      : entry)
  }

  if (results.length === 0) {
    return '(empty directory)'
  }

  const truncation = truncateHead(results.join('\n'), {
    maxBytes,
    maxLines: Number.MAX_SAFE_INTEGER,
  })
  let output = truncation.content
  const notices: string[] = []

  if (entryLimitReached) {
    notices.push(`${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`)
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(maxBytes)} limit reached`)
  }

  if (notices.length > 0) {
    output += `\n\n[${notices.join('. ')}]`
  }

  return output
}

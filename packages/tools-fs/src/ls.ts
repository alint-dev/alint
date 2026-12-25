// NOTICE: Directory listing format and truncation notices follow pi-mono's ls tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/ls.ts#L1-L188

import type { IgnoreOptions } from './ignore'

import { Buffer } from 'node:buffer'
import { lstat, readdir, stat } from 'node:fs/promises'

import { join, relative } from 'pathe'

import { createIgnoreMatcher, resolveContainedPath } from './ignore'
import { appendNotices, DEFAULT_MAX_BYTES, formatSize } from './truncate'

export const DEFAULT_LS_LIMIT = 500

export interface LsOptions extends IgnoreOptions {
  limit?: number
  maxBytes?: number
  path?: string
}

export async function listDirectory(cwd: string, options: LsOptions = {}): Promise<string> {
  const { candidate: dirPath, realPath } = await resolveContainedPath(cwd, options.path, 'Directory')
  if (!(await stat(dirPath)).isDirectory())
    throw new Error(`Not a directory: ${relative(cwd, dirPath) || '.'}`)

  const matcher = createIgnoreMatcher(cwd, options)
  if (await matcher.isIgnoredDirectory(dirPath) || (realPath !== dirPath && await matcher.isIgnoredDirectory(realPath)))
    return '(empty directory)'

  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_LS_LIMIT))
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const entries = (await readdir(dirPath)).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))

  const results: string[] = []
  let outputBytes = 0
  let count = 0
  let limitReached = false
  let byteLimitReached = false

  for (const name of entries) {
    const fullPath = join(dirPath, name)
    let entryStat
    try {
      entryStat = await lstat(fullPath)
    }
    catch {
      continue
    }

    if (entryStat.isSymbolicLink())
      continue

    const isDir = entryStat.isDirectory()
    const realEntryPath = realPath === dirPath
      ? undefined
      : join(realPath, name)
    if (isDir
      ? (await matcher.isIgnoredDirectory(fullPath) || (realEntryPath !== undefined && await matcher.isIgnoredDirectory(realEntryPath)))
      : (await matcher.isIgnoredFile(fullPath) || (realEntryPath !== undefined && await matcher.isIgnoredFile(realEntryPath)))) {
      continue
    }

    if (count >= limit) {
      limitReached = true
      break
    }

    const formatted = isDir
      ? `${name}/`
      : name
    const added = Buffer.byteLength(formatted, 'utf8') + (results.length > 0
      ? 1
      : 0)
    if (outputBytes + added > maxBytes) {
      byteLimitReached = true
      break
    }

    count++
    results.push(formatted)
    outputBytes += added
  }

  if (count === 0 && !byteLimitReached)
    return '(empty directory)'

  const notices: string[] = []
  if (limitReached)
    notices.push(`${limit} entries limit reached. Use limit=${limit * 2} for more`)
  if (byteLimitReached)
    notices.push(`${formatSize(maxBytes)} limit reached`)

  return appendNotices(results.join('\n'), notices)
}

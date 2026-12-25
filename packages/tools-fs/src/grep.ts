// NOTICE: Output formatting, match/byte caps, context lines, and notices follow pi-mono's grep tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/grep.ts#L1-L375

import type { IgnoreOptions } from './ignore'

import { Buffer } from 'node:buffer'
import { open, stat } from 'node:fs/promises'

import { join, relative } from 'pathe'

import { assertRelativePattern, BINARY_SNIFF_BYTES, createIgnoreMatcher, isBinaryBuffer, resolveContainedPath } from './ignore'
import { matchesGlobPattern, walkFiles } from './list'
import { appendNotices, DEFAULT_MAX_BYTES, formatSize, GREP_MAX_LINE_LENGTH, truncateLine } from './truncate'

export const DEFAULT_GREP_LIMIT = 100
export const DEFAULT_MAX_SEARCH_BYTES_PER_FILE = 512 * 1024

export interface GrepOptions extends IgnoreOptions {
  context?: number
  glob?: string
  ignoreCase?: boolean
  limit?: number
  literal?: boolean
  maxBytes?: number
  maxSearchBytesPerFile?: number
  path?: string
}

export async function grepFiles(cwd: string, pattern: string, options: GrepOptions = {}): Promise<string> {
  if (!pattern)
    throw new TypeError('Expected non-empty search pattern')

  const matchLine = compileMatcher(pattern, options.literal ?? false, options.ignoreCase ?? false)
  if (options.glob)
    assertRelativePattern(options.glob)

  const { candidate: searchPath, realPath } = await resolveContainedPath(cwd, options.path)
  const matcher = createIgnoreMatcher(cwd, options)
  const info = await stat(searchPath)

  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_GREP_LIMIT))
  const context = options.context && options.context > 0
    ? Math.min(Math.floor(options.context), 50)
    : 0
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const maxFileBytes = Math.max(1, Math.floor(options.maxSearchBytesPerFile ?? DEFAULT_MAX_SEARCH_BYTES_PER_FILE))

  const outputLines: string[] = []
  let outputBytes = 0
  let byteLimitReached = false
  let matchCount = 0
  let matchLimitReached = false
  let linesTruncated = false

  const pushLine = (relPath: string, lineNumber: number, raw: string, isMatch: boolean) => {
    if (byteLimitReached)
      return

    const { text, wasTruncated } = truncateLine(raw.replace(/\r$/, ''))
    if (wasTruncated)
      linesTruncated = true

    const line = isMatch
      ? `${relPath}:${lineNumber}: ${text}`
      : `${relPath}-${lineNumber}- ${text}`
    const added = Buffer.byteLength(line, 'utf8') + (outputLines.length > 0
      ? 1
      : 0)
    if (outputBytes + added > maxBytes) {
      byteLimitReached = true
      return
    }
    outputLines.push(line)
    outputBytes += added
  }

  const searchFile = async (filePath: string, relPath: string) => {
    let fileStat
    try {
      fileStat = await stat(filePath)
    }
    catch {
      return
    }

    // Check size BEFORE reading so large databases, archives, and logs never enter V8 heap.
    if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > maxFileBytes)
      return

    const text = await readSearchableText(filePath, fileStat.size)
    if (text === undefined)
      return

    const lines = text.split('\n')
    if (lines.at(-1) === '')
      lines.pop()

    const matched: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if (!matchLine(lines[i]))
        continue
      if (matchCount >= limit) {
        matchLimitReached = true
        break
      }
      matched.push(i)
      matchCount++
    }

    if (matched.length === 0)
      return

    const matchSet = new Set(matched)
    const emitted = new Set<number>()
    for (const idx of matched) {
      if (byteLimitReached)
        break
      for (let i = Math.max(0, idx - context); i <= Math.min(lines.length - 1, idx + context); i++) {
        if (byteLimitReached)
          break
        if (emitted.has(i))
          continue
        emitted.add(i)
        pushLine(relPath, i + 1, lines[i], matchSet.has(i))
      }
    }
  }

  if (info.isFile()) {
    if (!await matcher.isIgnoredFile(searchPath) && (realPath === searchPath || !await matcher.isIgnoredFile(realPath)))
      await searchFile(searchPath, relative(cwd, searchPath))
  }
  else if (info.isDirectory() && !await matcher.isIgnoredDirectory(searchPath) && (realPath === searchPath || !await matcher.isIgnoredDirectory(realPath))) {
    const negated = options.glob?.startsWith('!') ?? false
    const rawGlob = options.glob
      ? (negated
          ? options.glob.slice(1)
          : options.glob)
      : undefined

    for await (const filePath of walkFiles(realPath, { cwd, matcher })) {
      if (matchLimitReached || byteLimitReached)
        break
      const relFromSearch = relative(realPath, filePath)
      const displayFullPath = join(searchPath, relFromSearch)
      if (realPath !== searchPath && await matcher.isIgnoredFile(displayFullPath))
        continue
      if (rawGlob) {
        const hit = matchesGlobPattern(relFromSearch, rawGlob)
        if (negated
          ? hit
          : !hit) {
          continue
        }
      }
      await searchFile(filePath, relative(cwd, displayFullPath))
    }
  }

  if (matchCount === 0)
    return 'No matches found'

  const notices: string[] = []
  if (matchLimitReached)
    notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`)
  if (byteLimitReached)
    notices.push(`${formatSize(maxBytes)} limit reached`)
  if (linesTruncated)
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`)

  return appendNotices(outputLines.join('\n'), notices)
}

function compileMatcher(pattern: string, literal: boolean, ignoreCase: boolean): (line: string) => boolean {
  if (literal) {
    const needle = ignoreCase
      ? pattern.toLowerCase()
      : pattern
    return ignoreCase
      ? line => line.toLowerCase().includes(needle)
      : line => line.includes(needle)
  }
  const regex = new RegExp(pattern, ignoreCase ? 'i' : '')
  return line => regex.test(line)
}

async function readSearchableText(filePath: string, size: number): Promise<string | undefined> {
  const handle = await open(filePath, 'r')
  try {
    const headLen = Math.min(size, BINARY_SNIFF_BYTES)
    const head = Buffer.allocUnsafe(headLen)
    const { bytesRead } = await handle.read(head, 0, headLen, 0)
    const slice = head.subarray(0, bytesRead)
    if (isBinaryBuffer(slice))
      return undefined
    if (bytesRead >= size)
      return slice.toString('utf8')

    const rest = Buffer.allocUnsafe(size - bytesRead)
    const { bytesRead: restRead } = await handle.read(rest, 0, rest.length, bytesRead)
    return Buffer.concat([
      slice,
      rest.subarray(0, restRead),
    ]).toString('utf8')
  }
  catch {
    return undefined
  }
  finally {
    await handle.close()
  }
}

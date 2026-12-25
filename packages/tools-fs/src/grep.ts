// NOTICE: Output formatting, match/byte truncation limits, context line rendering, and notices
// are aligned with pi-mono's grep tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/grep.ts#L1-L375

import type { IgnoreOptions } from './ignore'

import { Buffer } from 'node:buffer'
import { open, stat } from 'node:fs/promises'
import { relative } from 'node:path'

import {
  assertRelativePattern,
  BINARY_SNIFF_BYTES,
  createIgnoreMatcher,
  isBinaryBuffer,
  resolveContainedPath,
  toPosixPath,
} from './ignore'
import { matchesGlobPattern, walkFiles } from './list'
import {
  DEFAULT_MAX_BYTES,
  formatSize,
  GREP_MAX_LINE_LENGTH,
  truncateHead,
  truncateLine,
} from './truncate'

export const DEFAULT_GREP_LIMIT = 100
export const DEFAULT_MAX_SEARCH_BYTES_PER_FILE = 512 * 1024 // 512KB

export interface GrepOptions extends IgnoreOptions {
  /** Number of context lines to show before and after each match (default: 0). */
  context?: number
  /** Filter files by glob pattern relative to search path (for example `src/**\/*.ts` or `*.ts`). */
  glob?: string
  /** Case-insensitive search (default: false). */
  ignoreCase?: boolean
  /** Maximum number of matches to return (default: 100). */
  limit?: number
  /** Treat pattern as literal substring instead of regular expression (default: false). */
  literal?: boolean
  /** Maximum bytes of output before truncating (default: 50KB). */
  maxBytes?: number
  /** Maximum file size in bytes to search; larger files are skipped before reading (default: 512KB). */
  maxSearchBytesPerFile?: number
  /** Directory or file path relative to project root (default: `.`). */
  path?: string
}

interface LineMatcher {
  test: (line: string) => boolean
}

export async function grepFiles(cwd: string, pattern: string, options: GrepOptions = {}): Promise<string> {
  if (!pattern) {
    throw new TypeError('Expected non-empty search pattern')
  }

  const lineMatcher = createLineMatcher(pattern, {
    ignoreCase: options.ignoreCase ?? false,
    literal: options.literal ?? false,
  })

  if (options.glob) {
    assertRelativePattern(options.glob)
  }

  const { candidate: searchPath, realPath } = await resolveContainedPath(cwd, options.path, { label: 'Path' })
  const matcher = createIgnoreMatcher(cwd, options)
  const info = await stat(searchPath)

  const effectiveLimit = Math.max(1, Math.floor(options.limit ?? DEFAULT_GREP_LIMIT))
  const contextLines = options.context && options.context > 0
    ? Math.min(Math.floor(options.context), 50)
    : 0
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const maxFileBytes = Math.max(1, Math.floor(options.maxSearchBytesPerFile ?? DEFAULT_MAX_SEARCH_BYTES_PER_FILE))

  const outputLines: string[] = []
  let outputBytes = 0
  let outputLineCount = 0
  let matchCount = 0
  let matchLimitReached = false
  let linesTruncated = false

  const pushOutputLine = (relativePath: string, lineNumber: number, rawLine: string, isMatch: boolean) => {
    const sanitized = rawLine.replace(/\r$/, '')
    const { text, wasTruncated } = truncateLine(sanitized)
    if (wasTruncated) {
      linesTruncated = true
    }

    const formatted = isMatch
      ? `${relativePath}:${lineNumber}: ${text}`
      : `${relativePath}-${lineNumber}- ${text}`

    // Stop storing once past maxBytes so memory stays bounded even with a high limit.
    if (outputBytes - 1 <= maxBytes) {
      outputLines.push(formatted)
    }
    outputBytes += Buffer.byteLength(formatted, 'utf8') + 1
    outputLineCount++
  }

  const searchSingleFile = async (filePath: string) => {
    let fileStat
    try {
      fileStat = await stat(filePath)
    }
    catch {
      return
    }

    // Check size BEFORE reading so large databases, archives, and logs never enter V8 heap.
    if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > maxFileBytes) {
      return
    }

    const text = await readSearchableTextFile(filePath, fileStat.size)
    if (text === undefined) {
      return
    }

    const relativePath = toPosixPath(relative(cwd, filePath))
    const lines = text.split('\n')
    // Drop the phantom empty element produced by a trailing newline.
    if (lines.length > 0 && lines.at(-1) === '') {
      lines.pop()
    }

    const matchedIndices: number[] = []
    for (let index = 0; index < lines.length; index++) {
      if (!lineMatcher.test(lines[index])) {
        continue
      }

      if (matchCount >= effectiveLimit) {
        matchLimitReached = true
        break
      }

      matchedIndices.push(index)
      matchCount++
    }

    if (matchedIndices.length === 0) {
      return
    }

    const matchSet = new Set(matchedIndices)
    const emitted = new Set<number>()

    for (const matchIndex of matchedIndices) {
      const start = Math.max(0, matchIndex - contextLines)
      const end = Math.min(lines.length - 1, matchIndex + contextLines)
      for (let index = start; index <= end; index++) {
        if (emitted.has(index)) {
          continue
        }
        emitted.add(index)
        pushOutputLine(relativePath, index + 1, lines[index], matchSet.has(index))
      }
    }
  }

  if (info.isFile()) {
    if (await matcher.isIgnoredFile(searchPath) || (realPath !== searchPath && await matcher.isIgnoredFile(realPath))) {
      return 'No matches found'
    }
    await searchSingleFile(searchPath)
  }
  else if (info.isDirectory()) {
    if (await matcher.isIgnoredDirectory(searchPath)) {
      return 'No matches found'
    }

    for await (const filePath of walkFiles(searchPath, { cwd, matcher })) {
      if (matchLimitReached) {
        break
      }

      if (options.glob) {
        const relToSearch = toPosixPath(relative(searchPath, filePath))
        const negated = options.glob.startsWith('!')
        const rawGlob = negated
          ? options.glob.slice(1)
          : options.glob
        const matched = matchesGlobPattern(relToSearch, rawGlob)
        if (negated
          ? matched
          : !matched) {
          continue
        }
      }

      await searchSingleFile(filePath)
    }
  }
  else {
    return 'No matches found'
  }

  if (matchCount === 0) {
    return 'No matches found'
  }

  const truncation = truncateHead(outputLines.join('\n'), {
    maxBytes,
    maxLines: Number.MAX_SAFE_INTEGER,
  })
  truncation.totalLines = outputLineCount
  truncation.totalBytes = Math.max(0, outputBytes - 1)

  let output = truncation.content
  const notices: string[] = []

  if (matchLimitReached) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`)
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(maxBytes)} limit reached`)
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`)
  }

  if (notices.length > 0) {
    output += `\n\n[${notices.join('. ')}]`
  }

  return output
}

function createLineMatcher(pattern: string, options: { ignoreCase: boolean, literal: boolean }): LineMatcher {
  if (options.literal) {
    if (options.ignoreCase) {
      const needle = pattern.toLowerCase()
      return {
        test: line => line.toLowerCase().includes(needle),
      }
    }
    return {
      test: line => line.includes(pattern),
    }
  }

  const regex = new RegExp(pattern, options.ignoreCase ? 'i' : '')
  return {
    test: line => regex.test(line),
  }
}

/**
 * Reads a bounded file after sniffing its first chunk for NUL bytes so binary files are skipped
 * without allocating a UTF-8 string.
 */
async function readSearchableTextFile(filePath: string, size: number): Promise<string | undefined> {
  const handle = await open(filePath, 'r')
  try {
    const sniffSize = Math.min(size, BINARY_SNIFF_BYTES)
    const prefix = Buffer.allocUnsafe(sniffSize)
    const { bytesRead } = await handle.read(prefix, 0, sniffSize, 0)
    const head = prefix.subarray(0, bytesRead)

    if (isBinaryBuffer(head)) {
      return undefined
    }

    if (bytesRead >= size) {
      return head.toString('utf8')
    }

    const restLength = size - bytesRead
    const rest = Buffer.allocUnsafe(restLength)
    const restRead = await handle.read(rest, 0, restLength, bytesRead)
    const full = Buffer.concat([
      head,
      rest.subarray(0, restRead.bytesRead),
    ])
    return full.toString('utf8')
  }
  catch {
    return undefined
  }
  finally {
    await handle.close()
  }
}

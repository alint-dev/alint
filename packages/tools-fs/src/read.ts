// NOTICE: Chunked streaming line selection, offset/limit pagination, and truncation notices
// are adapted from pi-mono's read tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/read.ts#L69-L364

import type { IgnoreOptions } from './ignore'
import type { TruncationResult } from './truncate'

import { Buffer } from 'node:buffer'
import { open } from 'node:fs/promises'
import { relative } from 'node:path'

import {
  BINARY_SNIFF_BYTES,
  createIgnoreMatcher,
  isBinaryBuffer,
  resolveContainedPath,
  toPosixPath,
} from './ignore'
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
} from './truncate'

// Files above this size stop streaming as soon as the requested page plus one trailing indicator
// line are read, avoiding gigabyte-scale disk scans just to report an exact total line count.
const maxExactLineCountBytes = 2 * 1024 * 1024

export interface ReadFileOptions extends IgnoreOptions {
  /** Maximum number of lines to return. */
  limit?: number
  /** Prefix each content line with its 1-based line number (`N | ...`). */
  lineNumbers?: boolean
  /** Maximum number of output bytes (default: 50KB). */
  maxBytes?: number
  /** Maximum number of output lines (default: 2000). */
  maxLines?: number
  /** 1-indexed line number to start reading from. */
  offset?: number
}

interface StreamedSelection {
  firstLineBytes: number
  stoppedEarly: boolean
  totalFileLines: number
  truncation: TruncationResult
}

export async function readFile(
  cwd: string,
  inputPath: string | undefined,
  options: ReadFileOptions = {},
): Promise<string> {
  if (!inputPath) {
    throw new TypeError('Expected file path')
  }

  const { candidate, realPath } = await resolveContainedPath(cwd, inputPath, { label: 'File' })
  const displayPath = toPosixPath(relative(cwd, candidate)) || '.'
  const matcher = createIgnoreMatcher(cwd, options)

  // Check both the requested path and the symlink-resolved target so an internal symlink
  // cannot bypass `.gitignore` or project ignore rules.
  if (await matcher.isIgnoredFile(candidate) || (realPath !== candidate && await matcher.isIgnoredFile(realPath))) {
    throw new Error(`Path "${displayPath}" is ignored and cannot be read.`)
  }

  const maxLines = Math.max(1, Math.floor(options.maxLines ?? DEFAULT_MAX_LINES))
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const offset = options.offset !== undefined
    ? Math.floor(options.offset)
    : undefined
  const limit = options.limit !== undefined
    ? Math.max(0, Math.floor(options.limit))
    : undefined

  const handle = await open(candidate, 'r')
  try {
    const stats = await handle.stat()
    if (stats.isDirectory()) {
      throw new Error(`Path "${displayPath}" is a directory, not a file.`)
    }

    const startLine = offset && offset > 0
      ? offset - 1
      : 0
    const startLineDisplay = startLine + 1
    const stopEarlyAfterPage = stats.isFile() && stats.size > maxExactLineCountBytes
    const end = stats.isFile() && stats.size > 0
      ? stats.size - 1
      : undefined
    const chunks = handle.createReadStream({ autoClose: false, end })

    const { firstLineBytes, stoppedEarly, totalFileLines, truncation } = await selectLinesFromStream(
      chunks,
      {
        displayPath,
        limit,
        maxBytes,
        maxLines,
        startLine,
        stopEarlyAfterPage,
      },
    )

    if (startLine >= totalFileLines) {
      throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`)
    }

    const userLimitedLines = limit === undefined
      ? undefined
      : Math.min(startLine + limit, totalFileLines) - startLine

    if (truncation.firstLineExceedsLimit) {
      return `[Line ${startLineDisplay} is ${formatSize(firstLineBytes)}, exceeds ${formatSize(maxBytes)} limit.]`
    }

    const body = options.lineNumbers
      ? formatWithLineNumbers(truncation.content, startLineDisplay)
      : truncation.content

    if (truncation.truncated) {
      const endLineDisplay = startLineDisplay + truncation.outputLines - 1
      const nextOffset = endLineDisplay + 1
      const totalLabel = stoppedEarly
        ? ` (${formatSize(stats.size)} file`
        : ` of ${totalFileLines}`

      if (truncation.truncatedBy === 'lines') {
        const suffix = stoppedEarly
          ? `${totalLabel}, ${maxLines} lines limit)`
          : totalLabel
        return `${body}\n\n[Showing lines ${startLineDisplay}-${endLineDisplay}${suffix}. Use offset=${nextOffset} to continue.]`
      }

      const suffix = stoppedEarly
        ? `${totalLabel}, ${formatSize(maxBytes)} limit)`
        : `${totalLabel} (${formatSize(maxBytes)} limit)`
      return `${body}\n\n[Showing lines ${startLineDisplay}-${endLineDisplay}${suffix}. Use offset=${nextOffset} to continue.]`
    }

    if (userLimitedLines !== undefined && (stoppedEarly || startLine + userLimitedLines < totalFileLines)) {
      const nextOffset = startLine + userLimitedLines + 1
      if (stoppedEarly) {
        return `${body}\n\n[More lines remain in ${formatSize(stats.size)} file. Use offset=${nextOffset} to continue.]`
      }
      const remaining = totalFileLines - (startLine + userLimitedLines)
      return `${body}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`
    }

    return body
  }
  finally {
    await handle.close()
  }
}

function formatWithLineNumbers(content: string, startLine: number): string {
  if (content.length === 0) {
    return ''
  }

  return content
    .split('\n')
    .map((line, index) => `${startLine + index} | ${line}`)
    .join('\n')
}

async function selectLinesFromStream(
  chunks: AsyncIterable<Buffer | Uint8Array>,
  options: {
    displayPath: string
    limit: number | undefined
    maxBytes: number
    maxLines: number
    startLine: number
    stopEarlyAfterPage: boolean
  },
): Promise<StreamedSelection> {
  const { displayPath, limit, maxBytes, maxLines, startLine, stopEarlyAfterPage } = options
  const endLine = limit === undefined
    ? Number.POSITIVE_INFINITY
    : startLine + limit
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const storedLines: string[] = []
  let storedBytes = 0
  let storedPastCaps = false
  let line = 0
  let selectedLines = 0
  let selectedBytes = 0
  let firstLineBytes = 0
  let lastLineEmpty = true
  let pieces: string[] | undefined = []
  let lineBytes = 0
  let lineHasText = false
  let sniffedBytes = 0
  let stoppedEarly = false

  const appendToLine = (text: string, start: number, end: number) => {
    lineHasText = true
    if (!pieces) {
      return
    }
    const piece = text.slice(start, end)
    // Never buffer an oversized single line into V8 memory; only measure its byte length.
    if (lineBytes <= maxBytes) {
      pieces.push(piece)
    }
    lineBytes += Buffer.byteLength(piece, 'utf8')
  }

  const finishLine = () => {
    if (pieces) {
      if (selectedLines === 0) {
        firstLineBytes = lineBytes
      }
      if (storedLines.length > maxLines || storedBytes > maxBytes) {
        storedPastCaps = true
      }
      const text = pieces.join('')
      storedBytes += Buffer.byteLength(text, 'utf8') + (storedLines.length > 0
        ? 1
        : 0)
      storedLines.push(text)
    }
    selectedLines++
    lastLineEmpty = !lineHasText
    pieces = storedPastCaps
      ? undefined
      : []
    lineBytes = 0
    lineHasText = false
  }

  const select = (text: string) => {
    let position = 0
    let selectionStart = -1

    while (true) {
      const selected = line >= startLine && line < endLine
      if (selected && selectionStart === -1) {
        selectionStart = position
      }
      const newline = text.indexOf('\n', position)
      const end = newline === -1
        ? text.length
        : newline
      if (selected && end > position) {
        appendToLine(text, position, end)
      }
      if (newline === -1) {
        break
      }
      if (selected) {
        finishLine()
        if (line + 1 === endLine) {
          selectedBytes += Buffer.byteLength(text.slice(selectionStart, newline), 'utf8')
          selectionStart = -1
        }
      }
      line++
      position = newline + 1
    }

    if (selectionStart !== -1) {
      selectedBytes += Buffer.byteLength(text.slice(selectionStart), 'utf8')
    }
  }

  for await (const rawChunk of chunks) {
    const chunk = rawChunk instanceof Uint8Array
      ? rawChunk
      : Uint8Array.from(rawChunk)

    if (sniffedBytes < BINARY_SNIFF_BYTES) {
      const remaining = BINARY_SNIFF_BYTES - sniffedBytes
      if (isBinaryBuffer(chunk.subarray(0, remaining))) {
        throw new Error(`Cannot read binary file: ${displayPath}`)
      }
      sniffedBytes += chunk.length
    }

    select(decoder.decode(chunk, { stream: true }))

    if (stopEarlyAfterPage && (
      storedPastCaps
      || (limit !== undefined && line > endLine)
      || (selectedLines === 0 && line === startLine && lineBytes > maxBytes)
    )) {
      stoppedEarly = true
      if (storedLines.length === 0 && lineHasText) {
        finishLine()
      }
      break
    }
  }

  if (!stoppedEarly) {
    select(decoder.decode())
    if (line >= startLine && line < endLine) {
      finishLine()
    }
  }

  const truncation: TruncationResult = {
    ...truncateHead(storedLines.join('\n'), { maxBytes, maxLines }),
    totalBytes: selectedBytes,
    totalLines: selectedBytes === 0
      ? 0
      : selectedLines - (lastLineEmpty ? 1 : 0),
  }

  return {
    firstLineBytes,
    stoppedEarly,
    totalFileLines: line + 1,
    truncation,
  }
}

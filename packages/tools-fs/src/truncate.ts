// NOTICE: Truncation limits, head-truncation semantics, and UTF-16 surrogate-safe
// line slicing are adapted from pi-mono's shared tool truncation utilities:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/truncate.ts#L1-L311

import { Buffer } from 'node:buffer'

export const DEFAULT_MAX_LINES = 2000
export const DEFAULT_MAX_BYTES = 50 * 1024 // 50KB
export const GREP_MAX_LINE_LENGTH = 500 // Max chars per grep match line

export interface TruncationOptions {
  /** Maximum number of bytes (default: 50KB). */
  maxBytes?: number
  /** Maximum number of lines (default: 2000). */
  maxLines?: number
}

export interface TruncationResult {
  content: string
  firstLineExceedsLimit: boolean
  maxBytes: number
  maxLines: number
  outputBytes: number
  outputLines: number
  totalBytes: number
  totalLines: number
  truncated: boolean
  truncatedBy: 'bytes' | 'lines' | null
}

/** Formats a byte count as a compact human-readable size matching pi-agent notices. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

/** Returns at most the first `maxUnits` UTF-16 code units without splitting a surrogate pair. */
export function sliceHead(text: string, maxUnits: number): string {
  const end = Math.max(0, maxUnits)
  return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))
    ? text.slice(0, end - 1)
    : text.slice(0, end)
}

/**
 * Truncates content from the head, keeping complete lines within both line and byte caps.
 * If the first line alone exceeds `maxBytes`, returns empty content with `firstLineExceedsLimit: true`.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES

  const totalBytes = Buffer.byteLength(content, 'utf8')
  const lines = splitLinesForCounting(content)
  const totalLines = lines.length

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      firstLineExceedsLimit: false,
      maxBytes,
      maxLines,
      outputBytes: totalBytes,
      outputLines: totalLines,
      totalBytes,
      totalLines,
      truncated: false,
      truncatedBy: null,
    }
  }

  const firstLineBytes = Buffer.byteLength(lines[0] ?? '', 'utf8')
  if (firstLineBytes > maxBytes) {
    return {
      content: '',
      firstLineExceedsLimit: true,
      maxBytes,
      maxLines,
      outputBytes: 0,
      outputLines: 0,
      totalBytes,
      totalLines,
      truncated: true,
      truncatedBy: 'bytes',
    }
  }

  const outputLines: string[] = []
  let outputBytes = 0
  let truncatedBy: 'bytes' | 'lines' = 'lines'

  for (let index = 0; index < lines.length && index < maxLines; index++) {
    const line = lines[index]
    const lineBytes = Buffer.byteLength(line, 'utf8') + (index > 0
      ? 1
      : 0)

    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes'
      break
    }

    outputLines.push(line)
    outputBytes += lineBytes
  }

  if (outputLines.length >= maxLines && outputBytes <= maxBytes) {
    truncatedBy = 'lines'
  }

  const outputContent = outputLines.join('\n')

  return {
    content: outputContent,
    firstLineExceedsLimit: false,
    maxBytes,
    maxLines,
    outputBytes: Buffer.byteLength(outputContent, 'utf8'),
    outputLines: outputLines.length,
    totalBytes,
    totalLines,
    truncated: true,
    truncatedBy,
  }
}

/** Truncates a single grep line to `maxChars` code units, adding a `[truncated]` suffix. */
export function truncateLine(
  line: string,
  maxChars: number = GREP_MAX_LINE_LENGTH,
): { text: string, wasTruncated: boolean } {
  if (line.length <= maxChars) {
    return { text: line, wasTruncated: false }
  }

  return {
    text: `${sliceHead(line, maxChars)}... [truncated]`,
    wasTruncated: true,
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xDC00 && code <= 0xDFFF
}

function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) {
    return []
  }

  const lines = content.split('\n')
  if (content.endsWith('\n')) {
    lines.pop()
  }

  return lines
}

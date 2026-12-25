// NOTICE: Bounded streaming reads, offset/limit pagination, and truncation notices
// follow pi-mono's read tool:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/read.ts#L69-L364

import type { IgnoreOptions } from './ignore'

import { Buffer } from 'node:buffer'
import { open } from 'node:fs/promises'

import { relative } from 'pathe'

import { BINARY_SNIFF_BYTES, createIgnoreMatcher, isBinaryBuffer, resolveContainedPath } from './ignore'
import { appendNotices, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize } from './truncate'

const maxExactLineCountBytes = 2 * 1024 * 1024

export interface ReadFileOptions extends IgnoreOptions {
  limit?: number
  lineNumbers?: boolean
  maxBytes?: number
  maxLines?: number
  offset?: number
}

export async function readFile(cwd: string, inputPath: string | undefined, options: ReadFileOptions = {}): Promise<string> {
  if (!inputPath)
    throw new TypeError('Expected file path')

  const { candidate, realPath } = await resolveContainedPath(cwd, inputPath, 'File')
  const displayPath = relative(cwd, candidate) || '.'
  const matcher = createIgnoreMatcher(cwd, options)

  if (await matcher.isIgnoredFile(candidate) || (realPath !== candidate && await matcher.isIgnoredFile(realPath)))
    throw new Error(`Path "${displayPath}" is ignored and cannot be read.`)

  const maxLines = Math.max(1, Math.floor(options.maxLines ?? DEFAULT_MAX_LINES))
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES))
  const startLine = options.offset && options.offset > 0
    ? Math.floor(options.offset) - 1
    : 0
  const userLimit = options.limit !== undefined
    ? Math.max(0, Math.floor(options.limit))
    : undefined
  const endLine = userLimit === undefined
    ? Number.POSITIVE_INFINITY
    : startLine + userLimit

  const handle = await open(candidate, 'r')
  try {
    const stats = await handle.stat()
    if (stats.isDirectory())
      throw new Error(`Path "${displayPath}" is a directory, not a file.`)

    const stopEarly = stats.isFile() && stats.size > maxExactLineCountBytes
    const end = stats.isFile() && stats.size > 0
      ? stats.size - 1
      : undefined
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

    const kept: string[] = []
    let keptBytes = 0
    let truncatedBy: 'bytes' | 'lines' | null = null
    let firstLineBytes = 0
    let firstLineOversized = false
    let lineIndex = 0
    let lineBuf = ''
    let lineBytes = 0
    let sniffed = 0
    let stoppedEarly = false

    const commitLine = () => {
      if (lineIndex >= startLine && lineIndex < endLine) {
        if (lineIndex === startLine)
          firstLineBytes = lineBytes

        if (truncatedBy === null) {
          if (kept.length === 0 && lineBytes > maxBytes) {
            firstLineOversized = true
            truncatedBy = 'bytes'
          }
          else if (kept.length >= maxLines) {
            truncatedBy = 'lines'
          }
          else {
            const added = lineBytes + (kept.length > 0
              ? 1
              : 0)
            if (keptBytes + added > maxBytes) {
              truncatedBy = 'bytes'
            }
            else {
              kept.push(lineBuf)
              keptBytes += added
            }
          }
        }
      }
      lineIndex++
      lineBuf = ''
      lineBytes = 0
    }

    const consume = (text: string) => {
      let pos = 0
      while (pos < text.length) {
        const nl = text.indexOf('\n', pos)
        const slice = nl === -1
          ? text.slice(pos)
          : text.slice(pos, nl)
        if (lineIndex >= startLine && lineIndex < endLine && truncatedBy === null) {
          // Never accumulate an oversized single line in V8 heap; only track its byte length.
          if (lineBytes <= maxBytes)
            lineBuf += slice
          lineBytes += Buffer.byteLength(slice, 'utf8')
        }
        if (nl === -1)
          break
        commitLine()
        pos = nl + 1
      }
    }

    for await (const raw of handle.createReadStream({ autoClose: false, end })) {
      const chunk = raw instanceof Uint8Array
        ? raw
        : Uint8Array.from(raw)
      if (sniffed < BINARY_SNIFF_BYTES) {
        if (isBinaryBuffer(chunk.subarray(0, BINARY_SNIFF_BYTES - sniffed)))
          throw new Error(`Cannot read binary file: ${displayPath}`)
        sniffed += chunk.length
      }

      consume(decoder.decode(chunk, { stream: true }))
      if (stopEarly && (truncatedBy !== null || lineIndex > endLine || (lineIndex === startLine && lineBytes > maxBytes))) {
        stoppedEarly = true
        if (lineIndex === startLine && lineBytes > maxBytes)
          commitLine()
        break
      }
    }

    if (!stoppedEarly) {
      consume(decoder.decode())
      commitLine()
    }

    const totalLines = lineIndex
    const startDisplay = startLine + 1
    if (startLine >= totalLines)
      throw new Error(`Offset ${options.offset} is beyond end of file (${totalLines} lines total)`)

    if (firstLineOversized)
      return `[Line ${startDisplay} is ${formatSize(firstLineBytes)}, exceeds ${formatSize(maxBytes)} limit.]`

    const rawBody = kept.join('\n')
    const body = options.lineNumbers && rawBody.length > 0
      ? rawBody.split('\n').map((line, i) => `${startDisplay + i} | ${line}`).join('\n')
      : rawBody

    if (truncatedBy !== null) {
      const endDisplay = startDisplay + kept.length - 1
      const next = endDisplay + 1
      const limitLabel = truncatedBy === 'lines'
        ? `${maxLines} lines limit`
        : `${formatSize(maxBytes)} limit`
      const detail = stoppedEarly
        ? ` (${formatSize(stats.size)} file, ${limitLabel})`
        : truncatedBy === 'bytes'
          ? ` of ${totalLines} (${limitLabel})`
          : ` of ${totalLines}`
      return appendNotices(body, [`Showing lines ${startDisplay}-${endDisplay}${detail}. Use offset=${next} to continue.`])
    }

    if (userLimit !== undefined && (stoppedEarly || startLine + userLimit < totalLines)) {
      const next = startLine + userLimit + 1
      const notice = stoppedEarly
        ? `More lines remain in ${formatSize(stats.size)} file. Use offset=${next} to continue.`
        : `${totalLines - (startLine + userLimit)} more lines in file. Use offset=${next} to continue.`
      return appendNotices(body, [notice])
    }

    return body
  }
  finally {
    await handle.close()
  }
}

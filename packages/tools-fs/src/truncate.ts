// NOTICE: Limits (2000 lines, 50KB, 500-char grep lines) and surrogate-safe line slicing
// follow pi-mono's shared truncation utilities:
// https://github.com/badlogic/pi-mono/blob/af101c22c96c41e673428eeed7bb6e101bf0c227/packages/coding-agent/src/core/tools/truncate.ts#L10-L311

export const DEFAULT_MAX_LINES = 2000
export const DEFAULT_MAX_BYTES = 50 * 1024
export const GREP_MAX_LINE_LENGTH = 500

export function appendNotices(content: string, notices: readonly string[]): string {
  return notices.length > 0
    ? `${content}\n\n[${notices.join('. ')}]`
    : content
}

export function formatSize(bytes: number): string {
  if (bytes < 1024)
    return `${bytes}B`
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

export function truncateLine(line: string, maxChars: number = GREP_MAX_LINE_LENGTH): { text: string, wasTruncated: boolean } {
  if (line.length <= maxChars)
    return { text: line, wasTruncated: false }

  const end = Math.max(0, maxChars)
  const high = line.charCodeAt(end - 1)
  const low = line.charCodeAt(end)
  const safeEnd = high >= 0xD800 && high <= 0xDBFF && low >= 0xDC00 && low <= 0xDFFF
    ? end - 1
    : end

  return { text: `${line.slice(0, safeEnd)}... [truncated]`, wasTruncated: true }
}

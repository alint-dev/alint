import { realpath } from 'node:fs/promises'

import Gitignore from 'gitignore-fs'

import { minimatch } from 'minimatch'
import { dirname, isAbsolute, relative, resolve } from 'pathe'

const windowsDrivePrefix = /^[a-z]:[\\/]/i
const parentTraversalSegment = /(?:^|[\\/])\.\.(?:[\\/]|$)/
const globOpts = { dot: true }

export const BINARY_SNIFF_BYTES = 8192

export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  '**/.git/**',
  '**/build/**',
  '**/dist/**',
  '**/node_modules/**',
  '**/vendor/**',
]

export interface IgnoreMatcher {
  isIgnoredDirectory: (absolutePath: string) => Promise<boolean>
  isIgnoredFile: (absolutePath: string) => Promise<boolean>
}

export interface IgnoreOptions {
  /** Additional ignore globs merged on top of the base ignore list (e.g. from alint config). */
  extraIgnore?: readonly string[] | string
  /** Whether to honor nested `.gitignore` files. Defaults to `true`. */
  gitignore?: boolean
  /** Replaces `DEFAULT_IGNORE_PATTERNS` when provided; spread `DEFAULT_IGNORE_PATTERNS` to extend. */
  ignore?: readonly string[] | string
}

export function assertRelativePattern(pattern: string): void {
  const raw = pattern.startsWith('!')
    ? pattern.slice(1)
    : pattern
  if (
    isAbsolute(raw)
    || raw.startsWith('/')
    || raw.startsWith('\\')
    || windowsDrivePrefix.test(raw)
    || parentTraversalSegment.test(raw)
  ) {
    throw new Error(`Glob pattern "${pattern}" must stay within the project root; use a relative pattern without ".." segments.`)
  }
}

export function createIgnoreMatcher(cwd: string, options: IgnoreOptions = {}): IgnoreMatcher {
  const root = resolve(cwd)
  const base = options.ignore === undefined
    ? [...DEFAULT_IGNORE_PATTERNS]
    : toStringArray(options.ignore)
  const patterns = [
    ...base,
    ...toStringArray(options.extraIgnore),
  ]
  const gitignore = options.gitignore === false
    ? undefined
    : new Gitignore()
  let realRootPromise: Promise<string> | undefined
  const relativeToRoot = async (absolutePath: string): Promise<string | undefined> => {
    const direct = relative(root, absolutePath)
    if (!isOutside(direct))
      return direct

    realRootPromise ??= resolveExistingRealpath(root)
    const realRoot = await realRootPromise
    if (realRoot !== root) {
      const fromReal = relative(realRoot, absolutePath)
      if (!isOutside(fromReal))
        return fromReal
    }

    return undefined
  }

  const isIgnoredDirectory = async (absolutePath: string): Promise<boolean> => {
    const rel = await relativeToRoot(absolutePath)
    if (!rel || rel === '.')
      return false
    if (matchesDirGlob(rel, patterns))
      return true

    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (matchesDirGlob(parts.slice(0, i).join('/'), patterns))
        return true
    }

    return gitignore
      ? await gitignore.ignores(`${absolutePath}/`)
      : false
  }

  const isIgnoredFile = async (absolutePath: string): Promise<boolean> => {
    const rel = await relativeToRoot(absolutePath)
    if (!rel || rel === '.')
      return false
    if (patterns.some(p => minimatch(rel, p, globOpts)))
      return true

    // Check ancestor directories so dir patterns like `data/` also block `read("data/local.db")`.
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (matchesDirGlob(parts.slice(0, i).join('/'), patterns))
        return true
    }

    return gitignore
      ? await gitignore.ignores(absolutePath)
      : false
  }

  return { isIgnoredDirectory, isIgnoredFile }
}

/** Detects binary payloads by scanning the first `BINARY_SNIFF_BYTES` for NUL (`0x00`). */
export function isBinaryBuffer(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)
}

export function resolveContainedDirectory(cwd: string, directory: string | undefined): string {
  const root = resolve(cwd)
  if (!directory)
    return root
  const candidate = resolve(root, directory)
  if (isOutside(relative(root, candidate)))
    throw new Error(`Directory "${directory}" is outside the project root. Pass a path relative to the project root, or "." for the root.`)
  return candidate
}

/** Resolves `inputPath` inside `cwd` and verifies its `realpath` target also stays inside `cwd`. */
export async function resolveContainedPath(
  cwd: string,
  inputPath: string | undefined,
  label = 'Path',
): Promise<{ candidate: string, realPath: string }> {
  const root = resolve(cwd)
  const candidate = inputPath
    ? resolve(root, inputPath)
    : root
  if (isOutside(relative(root, candidate)))
    throw new Error(`${label} "${inputPath}" is outside the project root. Pass a path relative to the project root, or "." for the root.`)

  const [realRoot, realCandidate] = await Promise.all([
    resolveExistingRealpath(root),
    resolveExistingRealpath(candidate),
  ])
  if (isOutside(relative(realRoot, realCandidate)))
    throw new Error(`${label} "${inputPath}" resolves outside the project root.`)

  return { candidate, realPath: realCandidate }
}

export function toStringArray(value: readonly string[] | string | undefined): string[] {
  if (Array.isArray(value))
    return [...value]
  return typeof value === 'string'
    ? [value]
    : []
}

function isOutside(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel)
}

function matchesDirGlob(rel: string, patterns: readonly string[]): boolean {
  return patterns.some(p =>
    minimatch(rel, p, globOpts)
    || minimatch(`${rel}/`, p, globOpts)
    || minimatch(`${rel}/__alint__`, p, globOpts),
  )
}

async function resolveExistingRealpath(target: string): Promise<string> {
  try {
    return resolve(await realpath(target))
  }
  catch {
    let current = target
    const suffix: string[] = []
    while (true) {
      const parent = dirname(current)
      if (parent === current)
        return target
      suffix.push(relative(parent, current))
      try {
        return resolve(await realpath(parent), ...suffix.reverse())
      }
      catch {
        current = parent
      }
    }
  }
}

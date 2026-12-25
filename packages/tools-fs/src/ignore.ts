import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import Gitignore from 'gitignore-fs'

import { minimatch } from 'minimatch'

const windowsDrivePrefix = /^[a-z]:[\\/]/i
const parentTraversalSegment = /(?:^|[\\/])\.\.(?:[\\/]|$)/
const minimatchOptions = { dot: true }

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
  /** Additional ignore globs merged on top of the base ignore list (for example from alint config). */
  extraIgnore?: readonly string[] | string
  /** Whether to honor nested `.gitignore` files. Defaults to `true`. */
  gitignore?: boolean
  /** Replaces `DEFAULT_IGNORE_PATTERNS` when provided; spread `DEFAULT_IGNORE_PATTERNS` to extend. */
  ignore?: readonly string[] | string
}

export interface ResolveContainedPathOptions {
  label?: string
}

export function assertRelativePattern(pattern: string): void {
  const normalized = pattern.startsWith('!')
    ? pattern.slice(1)
    : pattern

  if (
    isAbsolute(normalized)
    || normalized.startsWith('/')
    || normalized.startsWith('\\')
    || windowsDrivePrefix.test(normalized)
    || parentTraversalSegment.test(normalized)
  ) {
    throw new Error(`Glob pattern "${pattern}" must stay within the project root; use a relative pattern without ".." segments.`)
  }
}

export function assertRelativePatterns(patterns: readonly string[] | string | undefined): string[] {
  if (patterns === undefined) {
    return ['**/*']
  }

  const list = toStringArray(patterns)
  for (const pattern of list) {
    assertRelativePattern(pattern)
  }

  return list
}

export function createIgnoreMatcher(cwd: string, options: IgnoreOptions = {}): IgnoreMatcher {
  const projectRoot = resolve(cwd)
  const patterns = resolveEffectiveIgnorePatterns(options)
  const gitignore = options.gitignore === false
    ? undefined
    : new Gitignore()

  const isIgnoredDirectory = async (absolutePath: string): Promise<boolean> => {
    const rel = toPosixPath(relative(projectRoot, absolutePath))

    if (rel === '' || rel === '.') {
      return false
    }

    if (matchesIgnoredDirectory(rel, patterns)) {
      return true
    }

    if (gitignore) {
      return await gitignore.ignores(`${absolutePath}/`)
    }

    return false
  }

  const isIgnoredFile = async (absolutePath: string): Promise<boolean> => {
    const rel = toPosixPath(relative(projectRoot, absolutePath))

    if (rel === '' || rel === '.' || rel === '..' || rel.startsWith('../')) {
      return false
    }

    if (matchesIgnoredFile(rel, patterns)) {
      return true
    }

    // Check every ancestor directory segment against glob ignore patterns so
    // patterns like `data/` or `**/secrets/**` also block direct `read("data/local.db")`.
    const segments = rel.split('/')
    let ancestor = ''
    for (let index = 0; index < segments.length - 1; index++) {
      ancestor = ancestor
        ? `${ancestor}/${segments[index]}`
        : segments[index]
      if (matchesIgnoredDirectory(ancestor, patterns)) {
        return true
      }
    }

    if (gitignore) {
      return await gitignore.ignores(absolutePath)
    }

    return false
  }

  return {
    isIgnoredDirectory,
    isIgnoredFile,
  }
}

/** Detects binary payloads by checking for NUL (`0x00`) bytes in the sampled prefix. */
export function isBinaryBuffer(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, BINARY_SNIFF_BYTES)
  for (let index = 0; index < end; index++) {
    if (bytes[index] === 0) {
      return true
    }
  }
  return false
}

export function resolveContainedDirectory(cwd: string, directory: string | undefined): string {
  const projectRoot = resolve(cwd)
  if (!directory) {
    return projectRoot
  }

  const candidate = resolve(projectRoot, directory)
  const rel = relative(projectRoot, candidate)

  // Models frequently pass "/" intending project root, which path.resolve turns into the OS root
  // and would walk the entire filesystem if not rejected here.
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Directory "${directory}" is outside the project root. Pass a path relative to the project root, or "." for the root.`)
  }

  return candidate
}

/**
 * Resolves `inputPath` relative to `cwd` and guarantees both the lexical path and its
 * symlink-resolved target (`realpath`) remain inside `cwd`.
 */
export async function resolveContainedPath(
  cwd: string,
  inputPath: string | undefined,
  options: ResolveContainedPathOptions = {},
): Promise<{ candidate: string, realPath: string }> {
  const label = options.label ?? 'Path'
  const projectRoot = resolve(cwd)
  const candidate = inputPath
    ? resolve(projectRoot, inputPath)
    : projectRoot
  const rel = relative(projectRoot, candidate)

  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${label} "${inputPath}" is outside the project root. Pass a path relative to the project root, or "." for the root.`)
  }

  const realRoot = await resolveExistingRealpath(projectRoot)
  const realCandidate = await resolveExistingRealpath(candidate)
  const realRel = relative(realRoot, realCandidate)

  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new Error(`${label} "${inputPath}" resolves outside the project root.`)
  }

  return {
    candidate,
    realPath: realCandidate,
  }
}

export function resolveEffectiveIgnorePatterns(options: IgnoreOptions = {}): string[] {
  const base = options.ignore === undefined
    ? [...DEFAULT_IGNORE_PATTERNS]
    : toStringArray(options.ignore)
  const extra = toStringArray(options.extraIgnore)

  return extra.length > 0
    ? [
        ...base,
        ...extra,
      ]
    : base
}

export function toPosixPath(filePath: string): string {
  return sep === '/'
    ? filePath
    : filePath.split(sep).join('/')
}

export function toStringArray(value: readonly string[] | string | undefined): string[] {
  if (Array.isArray(value)) {
    return [...value]
  }

  return typeof value === 'string'
    ? [value]
    : []
}

function matchesIgnoredDirectory(relativePath: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern =>
    minimatch(relativePath, pattern, minimatchOptions)
    || minimatch(`${relativePath}/`, pattern, minimatchOptions)
    || minimatch(`${relativePath}/__alint__`, pattern, minimatchOptions),
  )
}

function matchesIgnoredFile(relativePath: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => minimatch(relativePath, pattern, minimatchOptions))
}

async function resolveExistingRealpath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath)
  }
  catch {
    // If the target itself does not exist (or is a dangling symlink), verify the closest
    // existing ancestor so symlinks in parent directories still cannot escape the project root.
    let current = targetPath
    const suffix: string[] = []

    while (true) {
      const parent = dirname(current)
      if (parent === current) {
        return targetPath
      }

      try {
        await lstat(parent)
        const resolvedParent = await realpath(parent)
        return resolve(resolvedParent, ...suffix.reverse())
      }
      catch {
        suffix.push(relative(parent, current))
        current = parent
      }
    }
  }
}

import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { glob } from 'tinyglobby'

const maxListedFiles = 160
const windowsDrivePrefix = /^[a-z]:[\\/]/i
const parentTraversalSegment = /(?:^|[\\/])\.\.(?:[\\/]|$)/

export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  '**/.git/**',
  '**/build/**',
  '**/dist/**',
  '**/node_modules/**',
  '**/vendor/**',
]

export interface ListFilesOptions {
  ignore?: readonly string[] | string
  patterns?: readonly string[] | string
}

export async function listFiles(root: string, options: ListFilesOptions = {}): Promise<string[]> {
  // Validate patterns before calling tinyglobby so absolute or parent-traversing globs
  // (for example "/**/*" or "../**/*") fail fast instead of walking outside the workspace root.
  const patterns = assertRelativePatterns(options.patterns)
  const ignore = options.ignore === undefined
    ? [...DEFAULT_IGNORE_PATTERNS]
    : toStringArray(options.ignore)

  try {
    return (await glob(patterns, {
      absolute: true,
      cwd: root,
      followSymbolicLinks: false,
      ignore,
      onlyFiles: true,
    })).slice(0, maxListedFiles)
  }
  catch {
    return []
  }
}

export function resolveContainedDirectory(cwd: string, directory: string | undefined): string {
  const projectRoot = resolve(cwd)
  if (!directory) {
    return projectRoot
  }

  const candidate = resolve(projectRoot, directory)

  // Models frequently pass "/" intending project root, which path.resolve turns into the OS root
  // and causes tinyglobby to walk the entire filesystem until V8 runs out of memory.
  if (isOutsideRoot(projectRoot, candidate)) {
    throw new Error(`Directory "${directory}" is outside the project root. Pass a path relative to the project root, or "." for the root.`)
  }

  // tinyglobby's followSymbolicLinks: false only prevents traversing symlinks beneath cwd;
  // passing a symlinked directory directly as cwd still escapes the project root unless we
  // verify the canonical target path as well.
  const realRoot = realpathOrNearestAncestor(projectRoot)
  const realCandidate = realpathOrNearestAncestor(candidate)
  if (realRoot && realCandidate && isOutsideRoot(realRoot, realCandidate)) {
    throw new Error(`Directory "${directory}" resolves outside the project root via symlink. Pass a directory contained inside the project root.`)
  }

  return candidate
}

export function toStringArray(value: readonly string[] | string | undefined): string[] {
  if (Array.isArray(value)) {
    return [...value]
  }

  return typeof value === 'string'
    ? [value]
    : []
}

function assertRelativePatterns(patterns: readonly string[] | string | undefined): string | string[] {
  if (patterns === undefined) {
    return '**/*'
  }

  const list = toStringArray(patterns)
  for (const pattern of list) {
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

  return typeof patterns === 'string'
    ? patterns
    : list
}

function isOutsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

function realpathOrNearestAncestor(targetPath: string): string | undefined {
  let current = targetPath
  while (true) {
    try {
      return realpathSync(current)
    }
    catch {
      const parent = dirname(current)
      if (parent === current) {
        return undefined
      }
      current = parent
    }
  }
}

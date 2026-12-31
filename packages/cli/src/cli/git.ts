import { readFile, stat } from 'node:fs/promises'

import { isNodeErrorCode } from '@alint-js/utils/node'
import { errorMessageFrom } from '@moeru/std'
import { parsePatch } from 'diff'
import { resolve } from 'pathe'
import { x } from 'tinyexec'

const gitTimeoutMs = 60_000
const gitlinkMode = '160000'

export interface ChangedLineRange {
  endLine: number
  startLine: number
}

export type DirtyChanges = GitChanges

export interface FindGitChangesOptions {
  baseRef?: string
}

export interface GitChanges {
  changedLines: ReadonlyMap<string, readonly ChangedLineRange[]>
  files: string[]
}

export class GitRefError extends Error {
  readonly ref: string

  constructor(ref: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'GitRefError'
    this.ref = ref
  }
}

/**
 * Collects staged, unstaged, and untracked changes relative to HEAD.
 * Deleted files and Git-controlled submodule worktrees stay outside the lint boundary.
 */
export async function findDirtyChanges(cwd: string): Promise<DirtyChanges> {
  return findGitChanges(cwd)
}

/**
 * Collects worktree changes relative to HEAD or the merge-base with `options.baseRef`.
 * Deleted files and Git-controlled submodule worktrees stay outside the lint boundary.
 */
export async function findGitChanges(
  cwd: string,
  options: FindGitChangesOptions = {},
): Promise<GitChanges> {
  const diffBase = options.baseRef === undefined
    ? await resolveHeadDiffBase(cwd)
    : await resolveMergeBase(cwd, options.baseRef)

  // Keep only readable source paths: deleted paths cannot be linted, and rename detection returns the new path.
  const changedFileArgs = [
    'diff',
    '--name-only',
    '-z',
    '--diff-filter=ACMRTUXB',
    '--find-renames',
    '--ignore-submodules=none',
    diffBase,
    '--',
  ]
  // Parse only added-line hunks. Pin standard prefixes and disable color/external diff so `parsePatch` always receives `a/` and `b/` unified diffs.
  const changedLinePatchArgs = [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--unified=0',
    '--diff-filter=ACMRTUXB',
    '--find-renames',
    '--ignore-submodules=none',
    '--submodule=short',
    diffBase,
    '--',
  ]
  const [tracked, untracked, patch, stagedEntries] = await Promise.all([
    runGit(cwd, changedFileArgs),
    runGit(cwd, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ]),
    runGit(cwd, changedLinePatchArgs),
    runGit(cwd, ['ls-files', '--stage', '-z']),
  ])
  const gitlinks = parseGitlinks(stagedEntries)
  const trackedFiles = withoutGitlinks(parseNullSeparatedPaths(tracked), gitlinks)
  const untrackedFiles = withoutGitlinks(parseNullSeparatedPaths(untracked), gitlinks)
  const changedLines = changedLinesFromPatch(patch, gitlinks)
  const readableUntrackedFiles: string[] = []

  await Promise.all(untrackedFiles.map(async (file) => {
    const lineCount = await readUntrackedFileLineCount(resolve(cwd, file))

    if (lineCount === undefined) {
      return
    }

    readableUntrackedFiles.push(file)

    if (lineCount > 0) {
      changedLines.set(file, [
        { endLine: lineCount, startLine: 1 },
      ])
    }
  }))

  const files = [
    ...new Set([
      ...trackedFiles,
      ...readableUntrackedFiles,
    ]),
  ].sort()

  return { changedLines, files }
}

export async function findGitRoot(cwd: string): Promise<string> {
  const root = (await runGit(cwd, ['rev-parse', '--show-toplevel'])).trim()

  if (root.length === 0) {
    throw new Error('Git did not return a repository root.')
  }

  return root
}

function changedLinesFromPatch(patch: string, gitlinks: ReadonlySet<string>): Map<string, ChangedLineRange[]> {
  const changedLines = new Map<string, ChangedLineRange[]>()

  for (const file of parsePatch(patch)) {
    const path = file.newFileName === undefined || file.newFileName === '/dev/null'
      ? undefined
      // Git names the new side of a patch `b/<path>`.
      : file.newFileName.startsWith('b/')
        ? file.newFileName.slice(2)
        : file.newFileName

    if (path === undefined || isWithinGitlink(path, gitlinks)) {
      continue
    }

    const lines: number[] = []

    for (const hunk of file.hunks) {
      let newLine = hunk.newStart

      for (const line of hunk.lines) {
        if (line.startsWith('+')) {
          lines.push(newLine)
          newLine += 1
        }
        else if (!line.startsWith('-') && !line.startsWith('\\')) {
          newLine += 1
        }
      }
    }

    const ranges = lineRanges(lines)

    if (ranges.length > 0) {
      changedLines.set(path, ranges)
    }
  }

  return changedLines
}

function isWithinGitlink(path: string, gitlinks: ReadonlySet<string>): boolean {
  for (const gitlink of gitlinks) {
    if (path === gitlink || path.startsWith(`${gitlink}/`)) {
      return true
    }
  }

  return false
}

function lineRanges(lines: readonly number[]): ChangedLineRange[] {
  const ranges: ChangedLineRange[] = []

  for (const line of lines) {
    const previous = ranges.at(-1)

    if (previous && line === previous.endLine + 1) {
      previous.endLine = line
    }
    else {
      ranges.push({ endLine: line, startLine: line })
    }
  }

  return ranges
}

function parseGitlinks(output: string): Set<string> {
  const gitlinks = new Set<string>()

  for (const entry of parseNullSeparatedPaths(output)) {
    const separator = entry.indexOf('\t')

    if (separator === -1 || !entry.startsWith(`${gitlinkMode} `)) {
      continue
    }

    gitlinks.add(entry.slice(separator + 1))
  }

  return gitlinks
}

function parseNullSeparatedPaths(output: string): string[] {
  return output.split('\0').filter(path => path.length > 0)
}

// Broken/circular symlinks, symlinked directories, untracked nested Git repositories, and permission-denied files cannot be read as source files.
async function readUntrackedFileLineCount(path: string): Promise<number | undefined> {
  try {
    const stats = await stat(path)

    if (!stats.isFile()) {
      return undefined
    }

    const content = await readFile(path, 'utf8')
    return content.length === 0
      ? 0
      : content.split('\n').length - (content.endsWith('\n')
        ? 1
        : 0)
  }
  catch (error) {
    if (
      isNodeErrorCode(error, 'EACCES')
      || isNodeErrorCode(error, 'EISDIR')
      || isNodeErrorCode(error, 'ELOOP')
      || isNodeErrorCode(error, 'ENOENT')
      || isNodeErrorCode(error, 'ENOTDIR')
      || isNodeErrorCode(error, 'EPERM')
    ) {
      return undefined
    }

    throw error
  }
}

// An unborn HEAD (before the first commit or on an orphan branch) has no commit to diff against; fall back to the repository's empty tree object.
async function resolveHeadDiffBase(cwd: string): Promise<string> {
  const result = await x('git', [
    'rev-parse',
    '--verify',
    '--quiet',
    'HEAD^{commit}',
  ], {
    nodeOptions: {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
    nodePath: false,
    throwOnError: false,
    timeout: gitTimeoutMs,
  })

  if (result.exitCode === 0) {
    return 'HEAD'
  }

  if (result.exitCode !== 1) {
    const message = result.stderr.trim()
    throw new Error(message.length > 0
      ? message
      : `Git rev-parse exited with status ${result.exitCode ?? 'unknown'}.`)
  }

  const emptyTree = (await runGit(cwd, [
    'hash-object',
    '-t',
    'tree',
    '--stdin',
  ])).trim()

  if (emptyTree.length === 0) {
    throw new Error('Git did not return an empty tree object id.')
  }

  return emptyTree
}

async function resolveMergeBase(cwd: string, baseRef: string): Promise<string> {
  const trimmedRef = baseRef.trim()

  if (trimmedRef.length === 0) {
    throw new GitRefError(baseRef, 'The --base option requires a non-empty Git ref.')
  }

  let baseCommit: string

  try {
    baseCommit = (await runGit(cwd, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${trimmedRef}^{commit}`,
    ])).trim()
  }
  catch (error) {
    throw new GitRefError(
      trimmedRef,
      `Could not resolve Git base ref "${trimmedRef}": ${errorMessageFrom(error) ?? 'ref not found'}.`,
      { cause: error },
    )
  }

  if (baseCommit.length === 0) {
    throw new GitRefError(trimmedRef, `Could not resolve Git base ref "${trimmedRef}".`)
  }

  let mergeBase: string

  try {
    mergeBase = (await runGit(cwd, ['merge-base', baseCommit, 'HEAD'])).trim()
  }
  catch (error) {
    throw new GitRefError(
      trimmedRef,
      `Could not find a Git merge-base between "${trimmedRef}" and HEAD: ${errorMessageFrom(error) ?? 'unrelated or shallow history'}.`,
      { cause: error },
    )
  }

  if (mergeBase.length === 0) {
    throw new GitRefError(trimmedRef, `Could not find a Git merge-base between "${trimmedRef}" and HEAD.`)
  }

  return mergeBase
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const result = await x('git', args, {
    nodeOptions: {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
    nodePath: false,
    throwOnError: true,
    timeout: gitTimeoutMs,
  })

  return result.stdout
}

function withoutGitlinks(paths: readonly string[], gitlinks: ReadonlySet<string>): string[] {
  return paths.filter(path => !isWithinGitlink(path, gitlinks))
}

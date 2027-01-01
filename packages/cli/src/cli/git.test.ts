import process from 'node:process'

import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { x } from 'tinyexec'
import { describe, expect, it } from 'vitest'

import { findDirtyChanges, findGitChanges, findGitRoot, GitRefError } from './git'

describe('git discovery', () => {
  it('finds staged, unstaged, and untracked files but excludes deleted files', async () => {
    const cwd = await createRepository()
    await writeFile(join(cwd, 'unstaged.ts'), 'changed\n', 'utf8')
    await writeFile(join(cwd, 'staged.ts'), 'staged\n', 'utf8')
    await git(cwd, ['add', 'staged.ts'])
    await writeFile(join(cwd, 'untracked.ts'), 'new\n', 'utf8')
    await rename(join(cwd, 'renamed-old.ts'), join(cwd, 'renamed-new.ts'))

    const { files } = await findDirtyChanges(cwd)

    expect(files).toContain('renamed-new.ts')
    expect(files).toContain('staged.ts')
    expect(files).toContain('unstaged.ts')
    expect(files).toContain('untracked.ts')
    expect(files).not.toContain('renamed-old.ts')
    expect(files).not.toContain('deleted.ts')
  })

  it('finds the root from a nested directory', async () => {
    const cwd = await createRepository()
    const nested = join(cwd, 'nested')
    await mkdir(nested)

    expect(await findGitRoot(nested)).toBe(cwd)
  })

  it('maps tracked and untracked changes to new-file line ranges', async () => {
    const cwd = await createRepository()
    await writeFile(join(cwd, 'unstaged.ts'), 'first\nchanged\nthird\n', 'utf8')
    await writeFile(join(cwd, 'untracked.ts'), 'new first\nnew second\n', 'utf8')

    const changes = await findDirtyChanges(cwd)

    expect(changes.files).toContain('unstaged.ts')
    expect(changes.files).toContain('untracked.ts')
    expect(changes.changedLines.get('unstaged.ts')).toEqual([
      { endLine: 3, startLine: 1 },
    ])
    expect(changes.changedLines.get('untracked.ts')).toEqual([
      { endLine: 2, startLine: 1 },
    ])
  })

  it('maps renamed and quoted Git paths to their current worktree paths', async () => {
    const cwd = await createRepository()
    const unicodePath = 'unicode-你好 file.ts'
    await writeFile(join(cwd, unicodePath), 'original\n', 'utf8')
    await git(cwd, ['add', unicodePath])
    await git(cwd, ['commit', '-m', 'add unicode path'])
    await writeFile(join(cwd, unicodePath), 'changed\n', 'utf8')
    await rename(join(cwd, 'renamed-old.ts'), join(cwd, 'renamed-new.ts'))
    await writeFile(join(cwd, 'renamed-new.ts'), 'changed after rename\n', 'utf8')

    const changes = await findDirtyChanges(cwd)

    expect(changes.changedLines.get(unicodePath)).toEqual([
      { endLine: 1, startLine: 1 },
    ])
    expect(changes.changedLines.get('renamed-new.ts')).toEqual([
      { endLine: 1, startLine: 1 },
    ])
    expect(changes.changedLines.has('renamed-old.ts')).toBe(false)
  })

  it('keeps registered submodules outside the repository lint boundary', async () => {
    const cwd = await createRepository()
    const source = await createSubmoduleRepository()
    await git(cwd, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      source,
      'vendor/example',
    ])
    await git(cwd, ['commit', '-am', 'add submodule'])
    await writeFile(join(source, 'input.ts'), 'updated upstream\n', 'utf8')
    await git(source, ['add', 'input.ts'])
    await git(source, ['commit', '-m', 'update submodule'])
    const updatedRevision = (await gitOutput(source, ['rev-parse', 'HEAD'])).trim()
    await git(join(cwd, 'vendor/example'), ['fetch', 'origin'])
    await git(join(cwd, 'vendor/example'), ['checkout', updatedRevision])
    await writeFile(join(cwd, 'vendor/example/input.ts'), 'dirty inside submodule\n', 'utf8')

    const changes = await findDirtyChanges(cwd)

    expect(changes.files).not.toContain('vendor/example')
    expect(changes.files.some(file => file.startsWith('vendor/example/'))).toBe(false)
    expect(changes.changedLines.has('vendor/example')).toBe(false)
  })

  it('collects branch commits relative to merge-base and ignores later base-branch commits', async () => {
    const cwd = await createRepository()
    const baseBranch = (await gitOutput(cwd, ['branch', '--show-current'])).trim()
    await git(cwd, ['checkout', '--', 'deleted.ts'])
    await git(cwd, ['checkout', '-b', 'feature/pr-diff'])
    await writeFile(join(cwd, 'staged.ts'), 'first\nbranch change\n', 'utf8')
    await writeFile(join(cwd, 'branch-new.ts'), 'added on branch\n', 'utf8')
    await rm(join(cwd, 'deleted.ts'))
    await git(cwd, ['add', '-A'])
    await git(cwd, ['commit', '-m', 'feature commit'])

    await git(cwd, ['checkout', baseBranch])
    await writeFile(join(cwd, 'base-only.ts'), 'unrelated main commit\n', 'utf8')
    await git(cwd, ['add', 'base-only.ts'])
    await git(cwd, ['commit', '-m', 'advance base branch'])

    await git(cwd, ['checkout', 'feature/pr-diff'])
    await writeFile(join(cwd, 'untracked-local.ts'), 'local draft\n', 'utf8')

    const changes = await findGitChanges(cwd, { baseRef: baseBranch })

    expect(changes.files).toEqual([
      'branch-new.ts',
      'staged.ts',
      'untracked-local.ts',
    ])
    expect(changes.files).not.toContain('base-only.ts')
    expect(changes.files).not.toContain('deleted.ts')
    expect(changes.changedLines.get('staged.ts')).toEqual([
      { endLine: 2, startLine: 1 },
    ])
    expect(changes.changedLines.get('branch-new.ts')).toEqual([
      { endLine: 1, startLine: 1 },
    ])
    expect(changes.changedLines.get('untracked-local.ts')).toEqual([
      { endLine: 1, startLine: 1 },
    ])
  })

  it('throws GitRefError for invalid or flag-like base refs', async () => {
    const cwd = await createRepository()

    await expect(findGitChanges(cwd, { baseRef: 'refs/heads/does-not-exist' })).rejects.toBeInstanceOf(GitRefError)
    await expect(findGitChanges(cwd, { baseRef: '--stat' })).rejects.toBeInstanceOf(GitRefError)
    await expect(findGitChanges(cwd, { baseRef: '   ' })).rejects.toBeInstanceOf(GitRefError)
  })

  it('maps changed lines accurately when diff.noprefix is enabled', async () => {
    const cwd = await createRepository()
    await mkdir(join(cwd, 'b'))
    await writeFile(join(cwd, 'b/nested.ts'), 'first\noriginal\n', 'utf8')
    await git(cwd, ['add', 'b/nested.ts'])
    await git(cwd, ['commit', '-m', 'add b/nested.ts'])
    await git(cwd, ['config', 'diff.noprefix', 'true'])

    await writeFile(join(cwd, 'b/nested.ts'), 'first\nchanged\n', 'utf8')
    await writeFile(join(cwd, 'unstaged.ts'), 'changed\n', 'utf8')

    const changes = await findDirtyChanges(cwd)

    expect(changes.files).toContain('b/nested.ts')
    expect(changes.changedLines.get('b/nested.ts')).toEqual([
      { endLine: 2, startLine: 2 },
    ])
    expect(changes.changedLines.get('unstaged.ts')).toEqual([
      { endLine: 1, startLine: 1 },
    ])
  })

  it('maps changed lines accurately when diff.mnemonicPrefix is enabled', async () => {
    const cwd = await createRepository()
    await git(cwd, ['config', 'diff.mnemonicPrefix', 'true'])
    await writeFile(join(cwd, 'unstaged.ts'), 'changed\n', 'utf8')

    const changes = await findDirtyChanges(cwd)

    expect(changes.files).toContain('unstaged.ts')
    expect(changes.changedLines.get('unstaged.ts')).toEqual([
      { endLine: 1, startLine: 1 },
    ])
  })

  it('skips broken, circular, directory, and nested-repository untracked entries', async () => {
    const cwd = await createRepository()
    await mkdir(join(cwd, 'subdir'))
    await symlink('does-not-exist.ts', join(cwd, 'broken-link.ts'))
    await symlink('loop-link.ts', join(cwd, 'loop-link.ts'))
    await symlink('subdir', join(cwd, 'dir-link'))

    const nestedRepo = join(cwd, 'nested-repo')
    await mkdir(nestedRepo)
    await git(nestedRepo, ['init'])
    await writeFile(join(nestedRepo, 'inside.ts'), 'nested\n', 'utf8')

    await writeFile(join(cwd, 'valid-untracked.ts'), 'line one\nline two\n', 'utf8')
    await symlink('valid-untracked.ts', join(cwd, 'valid-link.ts'))

    const changes = await findDirtyChanges(cwd)

    expect(changes.files).toContain('valid-untracked.ts')
    expect(changes.files).toContain('valid-link.ts')
    expect(changes.changedLines.get('valid-untracked.ts')).toEqual([
      { endLine: 2, startLine: 1 },
    ])
    expect(changes.changedLines.get('valid-link.ts')).toEqual([
      { endLine: 2, startLine: 1 },
    ])
    expect(changes.files).not.toContain('broken-link.ts')
    expect(changes.files).not.toContain('loop-link.ts')
    expect(changes.files).not.toContain('dir-link')
    expect(changes.files).not.toContain('nested-repo')
    expect(changes.files).not.toContain('nested-repo/')
    expect(changes.changedLines.has('broken-link.ts')).toBe(false)
    expect(changes.changedLines.has('loop-link.ts')).toBe(false)
    expect(changes.changedLines.has('dir-link')).toBe(false)
    expect(changes.changedLines.has('nested-repo')).toBe(false)
    expect(changes.changedLines.has('nested-repo/')).toBe(false)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips unreadable permission-denied untracked files', async () => {
    const cwd = await createRepository()
    const lockedPath = join(cwd, 'locked.ts')
    await writeFile(lockedPath, 'secret\n', 'utf8')
    await writeFile(join(cwd, 'readable.ts'), 'ok\n', 'utf8')
    await chmod(lockedPath, 0o000)

    try {
      const changes = await findDirtyChanges(cwd)

      expect(changes.files).toContain('readable.ts')
      expect(changes.changedLines.get('readable.ts')).toEqual([
        { endLine: 1, startLine: 1 },
      ])
      expect(changes.files).not.toContain('locked.ts')
      expect(changes.changedLines.has('locked.ts')).toBe(false)
    }
    finally {
      await chmod(lockedPath, 0o644)
    }
  })

  it('collects staged and untracked changes on an unborn HEAD before the first commit', async () => {
    const cwd = await createUnbornRepository()

    const emptyChanges = await findDirtyChanges(cwd)
    expect(emptyChanges.files).toEqual([])
    expect(emptyChanges.changedLines.size).toBe(0)

    await writeFile(join(cwd, 'staged.ts'), 'first\nsecond\n', 'utf8')
    await writeFile(join(cwd, 'staged-modified.ts'), 'v1\n', 'utf8')
    await writeFile(join(cwd, 'staged-deleted.ts'), 'temporary\n', 'utf8')
    await writeFile(join(cwd, 'untracked.ts'), 'draft\n', 'utf8')
    await git(cwd, [
      'add',
      'staged.ts',
      'staged-modified.ts',
      'staged-deleted.ts',
    ])
    await writeFile(join(cwd, 'staged-modified.ts'), 'v1\nv2\nv3\n', 'utf8')
    await rm(join(cwd, 'staged-deleted.ts'))

    const changes = await findDirtyChanges(cwd)

    expect(changes.files).toEqual([
      'staged-modified.ts',
      'staged.ts',
      'untracked.ts',
    ])
    expect(changes.changedLines.get('staged.ts')).toEqual([
      { endLine: 2, startLine: 1 },
    ])
    expect(changes.changedLines.get('staged-modified.ts')).toEqual([
      { endLine: 3, startLine: 1 },
    ])
    expect(changes.changedLines.get('untracked.ts')).toEqual([
      { endLine: 1, startLine: 1 },
    ])
    expect(changes.changedLines.has('staged-deleted.ts')).toBe(false)
  })

  it('throws GitRefError when --base is used on an unborn HEAD', async () => {
    const unbornCwd = await createUnbornRepository()
    await expect(findGitChanges(unbornCwd, { baseRef: 'main' })).rejects.toBeInstanceOf(GitRefError)

    const cwd = await createRepository()
    const baseBranch = (await gitOutput(cwd, ['branch', '--show-current'])).trim()
    await git(cwd, ['checkout', '--orphan', 'orphan-branch'])
    await expect(findGitChanges(cwd, { baseRef: baseBranch })).rejects.toBeInstanceOf(GitRefError)
  })

  it('rejects when called outside a Git repository', async () => {
    const nonGitDir = await realpath(await mkdtemp(join(tmpdir(), 'alint-non-git-')))

    await expect(findDirtyChanges(nonGitDir)).rejects.toThrow(/not a git repository/i)
  })
})

async function createRepository(): Promise<string> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alint-git-')))
  await git(cwd, ['init'])
  await git(cwd, ['config', 'user.email', 'test@example.com'])
  await git(cwd, ['config', 'user.name', 'Test'])

  for (const file of [
    'deleted.ts',
    'renamed-old.ts',
    'staged.ts',
    'unstaged.ts',
  ]) {
    await writeFile(join(cwd, file), 'original\n', 'utf8')
  }

  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-m', 'initial'])
  await rm(join(cwd, 'deleted.ts'))
  return cwd
}

async function createSubmoduleRepository(): Promise<string> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alint-submodule-')))
  await git(cwd, ['init'])
  await git(cwd, ['config', 'user.email', 'test@example.com'])
  await git(cwd, ['config', 'user.name', 'Test'])
  await writeFile(join(cwd, 'input.ts'), 'original\n', 'utf8')
  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-m', 'initial'])
  return cwd
}

async function createUnbornRepository(): Promise<string> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alint-unborn-')))
  await git(cwd, ['init'])
  await git(cwd, ['config', 'user.email', 'test@example.com'])
  await git(cwd, ['config', 'user.name', 'Test'])
  return cwd
}

async function git(cwd: string, args: string[]): Promise<void> {
  await gitOutput(cwd, args)
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const result = await x('git', args, {
    nodeOptions: { cwd },
    nodePath: false,
    throwOnError: true,
  })

  return result.stdout
}

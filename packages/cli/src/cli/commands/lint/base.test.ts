import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { x } from 'tinyexec'
import { describe, expect, it } from 'vitest'

import { executeCli } from '../../cli'

describe('lint --base', () => {
  it('lints committed PR-branch files on a clean worktree and excludes unrelated base commits', async () => {
    const { baseBranch, io } = await createRepository()
    await git(io.cwd, ['checkout', '-b', 'feature/ci-diff'])
    await writeFile(join(io.cwd, 'branch-edited.ts'), 'branch edit\n', 'utf8')
    await writeFile(join(io.cwd, 'branch-added.ts'), 'branch added\n', 'utf8')
    await git(io.cwd, ['add', 'branch-edited.ts', 'branch-added.ts'])
    await git(io.cwd, ['commit', '-m', 'branch changes'])

    await git(io.cwd, ['checkout', baseBranch])
    await writeFile(join(io.cwd, 'base-only.ts'), 'main moved forward\n', 'utf8')
    await git(io.cwd, ['add', 'base-only.ts'])
    await git(io.cwd, ['commit', '-m', 'base commit after branch'])

    await git(io.cwd, ['checkout', 'feature/ci-diff'])

    const exitCode = await executeCli([
      'node',
      'alint',
      '--base',
      baseBranch,
      '--format',
      'json',
    ], io)
    const diagnostics = JSON.parse(io.stdoutText).diagnostics as Array<{ filePath: string }>

    expect(exitCode).toBe(0)
    expect(diagnostics.map(diagnostic => diagnostic.filePath).sort()).toEqual([
      join(io.cwd, 'branch-added.ts'),
      join(io.cwd, 'branch-edited.ts'),
    ])
  })

  it('filters diagnostics to lines changed relative to the base ref', async () => {
    const { baseBranch, io } = await createRepository(locatedConfig())
    await writeFile(join(io.cwd, 'clean.ts'), 'first\noriginal\nthird\n', 'utf8')
    await git(io.cwd, ['add', 'clean.ts'])
    await git(io.cwd, ['commit', '-m', 'add line fixture'])

    await git(io.cwd, ['checkout', '-b', 'feature/line-diff'])
    await writeFile(join(io.cwd, 'clean.ts'), 'first\nchanged\nthird\n', 'utf8')
    await git(io.cwd, ['add', 'clean.ts'])
    await git(io.cwd, ['commit', '-m', 'change line 2'])

    const exitCode = await executeCli([
      'node',
      'alint',
      '--base',
      baseBranch,
      '--format',
      'json',
    ], io)
    const diagnostics = JSON.parse(io.stdoutText).diagnostics as Array<{ message: string }>

    expect(exitCode).toBe(0)
    expect(diagnostics.map(diagnostic => diagnostic.message)).toEqual([
      'changed line',
      'file-wide finding',
    ])
  })

  it('uses the Git root when invoked from a nested directory', async () => {
    const { baseBranch, io } = await createRepository()
    await git(io.cwd, ['checkout', '-b', 'feature/nested'])
    await writeFile(join(io.cwd, 'branch-edited.ts'), 'branch edit\n', 'utf8')
    await git(io.cwd, ['add', 'branch-edited.ts'])
    await git(io.cwd, ['commit', '-m', 'edit file'])

    const root = io.cwd
    const nested = join(root, 'nested')
    await mkdir(nested)
    io.cwd = nested

    const exitCode = await executeCli([
      'node',
      'alint',
      '--base',
      baseBranch,
      '--format',
      'json',
    ], io)
    const diagnostics = JSON.parse(io.stdoutText).diagnostics as Array<{ filePath: string }>

    expect(exitCode).toBe(0)
    expect(diagnostics.map(diagnostic => diagnostic.filePath)).toEqual([
      join(root, 'branch-edited.ts'),
    ])
  })

  it('exits successfully without running when nothing changed relative to the base ref', async () => {
    const { baseBranch, io } = await createRepository()

    const exitCode = await executeCli(['node', 'alint', '--base', baseBranch], io)

    expect(exitCode).toBe(0)
    expect(io.stderrText).toBe('')
    expect(io.stdoutText).toBe('')
  })

  it('rejects combining --base with --dirty', async () => {
    const { baseBranch, io } = await createRepository()

    const exitCode = await executeCli([
      'node',
      'alint',
      '--dirty',
      '--base',
      baseBranch,
    ], io)

    expect(exitCode).toBe(2)
    expect(io.stderrText).toBe('The --dirty and --base options cannot be used together.\n')
    expect(io.stdoutText).toBe('')
  })

  it('rejects positional file arguments', async () => {
    const { baseBranch, io } = await createRepository()

    const exitCode = await executeCli([
      'node',
      'alint',
      '--base',
      baseBranch,
      'clean.ts',
    ], io)

    expect(exitCode).toBe(2)
    expect(io.stderrText).toBe('The --base option does not accept file arguments.\n')
    expect(io.stdoutText).toBe('')
  })

  it('exits with code 2 and a clear error when the base ref does not exist', async () => {
    const { io } = await createRepository()

    const exitCode = await executeCli([
      'node',
      'alint',
      '--base',
      'nonexistent-ref',
    ], io)

    expect(exitCode).toBe(2)
    expect(io.stderrText).toContain('Could not resolve Git base ref "nonexistent-ref"')
    expect(io.stdoutText).toBe('')
  })

  it('does not treat the --base value as a subcommand when printing help', async () => {
    const { io } = await createRepository()

    const exitCode = await executeCli([
      'node',
      'alint',
      '--base',
      'config',
      '--help',
    ], io)

    expect(exitCode).toBe(0)
    expect(io.stdoutText).toContain('--base <ref>')
  })
})

interface TestIo {
  cwd: string
  env: NodeJS.ProcessEnv
  stderr: { write: (chunk: string) => void }
  stderrText: string
  stdout: { write: (chunk: string) => void }
  stdoutText: string
}

function config(): string {
  return `export default [{
    files: ['**/*.ts'],
    language: 'plaintext',
    plugins: {
      test: {
        rules: {
          visit: {
            create: context => ({
              onTargetFile: target => context.report({
                filePath: target.file.path,
                message: 'visited',
              }),
            }),
          },
        },
      },
    },
    rules: { 'test/visit': 'warn' },
  }]\n`
}

async function createRepository(configSource = config()): Promise<{ baseBranch: string, io: TestIo }> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alint-base-')))
  const configHome = await realpath(await mkdtemp(join(tmpdir(), 'alint-base-config-')))
  const io: TestIo = {
    cwd,
    env: { ...process.env, CI: 'true', XDG_CONFIG_HOME: configHome },
    stderr: {
      write: chunk => io.stderrText += chunk,
    },
    stderrText: '',
    stdout: {
      write: chunk => io.stdoutText += chunk,
    },
    stdoutText: '',
  }
  await git(cwd, ['init'])
  await git(cwd, ['config', 'user.email', 'test@example.com'])
  await git(cwd, ['config', 'user.name', 'Test'])
  await git(cwd, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(cwd, 'alint.config.ts'), configSource, 'utf8')
  await writeFile(join(cwd, 'clean.ts'), 'original\n', 'utf8')
  await writeFile(join(cwd, 'branch-edited.ts'), 'original\n', 'utf8')
  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-m', 'initial'])
  const baseBranch = (await gitOutput(cwd, ['branch', '--show-current'])).trim()
  return { baseBranch, io }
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

function locatedConfig(): string {
  return `export default [{
    files: ['**/*.ts'],
    language: 'plaintext',
    plugins: {
      test: {
        rules: {
          visit: {
            create: context => ({
              onTargetFile: target => {
                context.report({
                  filePath: target.file.path,
                  loc: { start: { column: 0, line: 1 } },
                  message: 'unchanged line',
                })
                context.report({
                  filePath: target.file.path,
                  loc: { start: { column: 0, line: 2 } },
                  message: 'changed line',
                })
                context.report({
                  filePath: target.file.path,
                  message: 'file-wide finding',
                })
              },
            }),
          },
        },
      },
    },
    rules: { 'test/visit': 'warn' },
  }]\n`
}

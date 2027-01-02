import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  createIgnoreMatcher,
  createTools,
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  findFiles,
  GREP_MAX_LINE_LENGTH,
  grepFiles,
  listDirectory,
  listFiles,
  readFile,
  resolveContainedPath,
} from './index'

async function createProject(options: { gitInit?: boolean } = {}): Promise<{ cwd: string, outsidePath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'alint-tools-fs-'))
  const cwd = join(root, 'project')

  await mkdir(join(cwd, 'src/alpha'), { recursive: true })
  await mkdir(join(cwd, 'src/beta'), { recursive: true })
  await mkdir(join(cwd, 'vendor/generated'), { recursive: true })
  await mkdir(join(cwd, '.venv'), { recursive: true })

  if (options.gitInit) {
    execFileSync('git', ['init', '-q'], { cwd })
  }

  await writeFile(join(cwd, 'README.md'), '# Readme\n')
  await writeFile(join(cwd, 'src/alpha/keep.txt'), 'alpha NEEDLE line\nsecond line\nthird line\n')
  await writeFile(join(cwd, 'src/beta/keep.txt'), 'beta NEEDLE line\n')
  await writeFile(join(cwd, 'vendor/generated/ignored.txt'), 'vendor NEEDLE line\n')
  await writeFile(join(cwd, '.venv/lib.txt'), 'venv NEEDLE line\n')

  const outsidePath = join(root, 'outside.txt')
  await writeFile(outsidePath, 'outside project root\n')

  return { cwd, outsidePath }
}

function toolNamed(cwd: string, name: string, options?: Parameters<typeof createTools>[1]) {
  const tool = createTools(cwd, options).find(candidate => candidate.name === name)

  if (!tool) {
    throw new Error(`Expected tool "${name}"`)
  }

  return tool
}

describe('createTools', () => {
  it('exposes the four pi-agent-aligned filesystem tools', () => {
    const names = createTools('/repo').map(tool => tool.name)

    expect(names).toEqual([
      'read',
      'grep',
      'find',
      'ls',
    ])
  })

  it('uses strict-provider-compatible parameter schemas', () => {
    for (const tool of createTools('/repo')) {
      const parameters = tool.parameters as {
        additionalProperties?: boolean
        properties: Record<string, unknown>
        required?: string[]
      }

      expect(parameters.additionalProperties).toBe(false)
      expect(parameters.required).toEqual(Object.keys(parameters.properties))
    }

    const grepParameters = toolNamed('/repo', 'grep').parameters as {
      properties: Record<string, unknown>
    }

    expect(JSON.stringify(grepParameters.properties)).toContain('"type":"null"')
  })

  it('finds files while honoring base ignores and glob patterns', async () => {
    const { cwd } = await createProject()

    const listed = String(await toolNamed(cwd, 'find').execute({ pattern: '**/*.txt' }))

    expect(listed).toContain('src/alpha/keep.txt')
    expect(listed).toContain('src/beta/keep.txt')
    expect(listed).not.toContain('vendor/generated/ignored.txt')
  })

  it('matches basename-only globs at any depth in find', async () => {
    const { cwd } = await createProject()

    const listed = String(await toolNamed(cwd, 'find').execute({ pattern: '*.txt' }))

    expect(listed).toContain('src/alpha/keep.txt')
    expect(listed).toContain('src/beta/keep.txt')
  })

  it('extends builtins by spreading DEFAULT_IGNORE_PATTERNS or via extraIgnore', async () => {
    const { cwd } = await createProject()

    const spreadListed = String(await toolNamed(cwd, 'find', {
      ignore: [...DEFAULT_IGNORE_PATTERNS, '**/.venv/**'],
    }).execute({ pattern: '**/*.txt' }))

    expect(spreadListed).toContain('src/alpha/keep.txt')
    expect(spreadListed).not.toContain('vendor/generated/ignored.txt')
    expect(spreadListed).not.toContain('.venv/lib.txt')

    const extraListed = String(await toolNamed(cwd, 'find', {
      extraIgnore: ['**/.venv/**'],
    }).execute({ pattern: '**/*.txt' }))

    expect(extraListed).toContain('src/alpha/keep.txt')
    expect(extraListed).not.toContain('vendor/generated/ignored.txt')
    expect(extraListed).not.toContain('.venv/lib.txt')
  })

  it('replaces the builtins when ignore is passed without them', async () => {
    const { cwd } = await createProject()

    const listed = String(await toolNamed(cwd, 'find', {
      ignore: ['**/.venv/**'],
    }).execute({ pattern: '**/*.txt' }))

    expect(listed).not.toContain('.venv/lib.txt')
    expect(listed).toContain('vendor/generated/ignored.txt')
  })

  it('lists direct directory contents sorted alphabetically with "/" suffix for directories', async () => {
    const { cwd } = await createProject()

    const entries = String(await toolNamed(cwd, 'ls').execute({ path: '.' }))
    const lines = entries.split('\n')

    expect(lines).toContain('README.md')
    expect(lines).toContain('src/')
    expect(lines).not.toContain('vendor/')
    expect(lines).not.toContain('src/alpha/')
  })

  it('supports read with offset, limit, and optional 1-based line numbers', async () => {
    const { cwd } = await createProject()

    const plain = String(await toolNamed(cwd, 'read').execute({
      limit: 1,
      offset: 2,
      path: 'src/alpha/keep.txt',
    }))

    expect(plain).toContain('second line')
    expect(plain).not.toContain('alpha NEEDLE line')
    expect(plain).toContain('Use offset=3 to continue.')

    const numbered = String(await toolNamed(cwd, 'read', { lineNumbers: true }).execute({
      limit: 2,
      offset: 2,
      path: 'src/alpha/keep.txt',
    }))

    expect(numbered).toContain('2 | second line')
    expect(numbered).toContain('3 | third line')
    expect(numbered).not.toMatch(/^\d+ \| \[/)
  })

  it('truncates read output at DEFAULT_MAX_LINES and DEFAULT_MAX_BYTES with continuation notices', async () => {
    const { cwd } = await createProject()
    const manyLines = Array.from({ length: DEFAULT_MAX_LINES + 50 }, (_, index) => `line-${index + 1}`).join('\n')
    await writeFile(join(cwd, 'src/many.txt'), manyLines)

    const lineTruncated = String(await toolNamed(cwd, 'read').execute({ path: 'src/many.txt' }))
    expect(lineTruncated).toContain(`Showing lines 1-${DEFAULT_MAX_LINES} of ${DEFAULT_MAX_LINES + 50}`)
    expect(lineTruncated).toContain(`Use offset=${DEFAULT_MAX_LINES + 1} to continue.`)

    const oversizedLine = 'x'.repeat(DEFAULT_MAX_BYTES + 1024)
    await writeFile(join(cwd, 'src/single-huge-line.txt'), `${oversizedLine}\n`)

    const oversizedOutput = String(await toolNamed(cwd, 'read').execute({ path: 'src/single-huge-line.txt' }))
    expect(oversizedOutput).toContain('exceeds 50.0KB limit')
  })

  it('searches contents with regex, literal, ignoreCase, glob, context, and single-file path', async () => {
    const { cwd } = await createProject()

    const regexMatches = String(await toolNamed(cwd, 'grep').execute({
      context: 1,
      glob: '*.txt',
      ignoreCase: true,
      path: 'src/alpha',
      pattern: 'needle\\s+line',
    }))

    expect(regexMatches).toContain('src/alpha/keep.txt:1: alpha NEEDLE line')
    expect(regexMatches).toContain('src/alpha/keep.txt-2- second line')
    expect(regexMatches).not.toContain('src/beta/keep.txt')

    const literalMatches = String(await toolNamed(cwd, 'grep').execute({
      literal: true,
      path: 'src/beta/keep.txt',
      pattern: 'beta NEEDLE',
    }))

    expect(literalMatches).toBe('src/beta/keep.txt:1: beta NEEDLE line')
  })

  it('truncates long grep match lines to GREP_MAX_LINE_LENGTH and enforces match limits', async () => {
    const { cwd } = await createProject()
    const longLine = `NEEDLE ${'a'.repeat(GREP_MAX_LINE_LENGTH + 200)}`
    await writeFile(join(cwd, 'src/long.txt'), `${longLine}\nsecond NEEDLE\n`)

    const matches = String(await toolNamed(cwd, 'grep').execute({
      limit: 1,
      path: 'src/long.txt',
      pattern: 'NEEDLE',
    }))

    expect(matches).toContain('... [truncated]')
    expect(matches).toContain('1 matches limit reached. Use limit=2 for more, or refine pattern')
    expect(matches).toContain(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`)
  })

  it('rejects paths and symlinks outside the project root across all four tools', async () => {
    const { cwd, outsidePath } = await createProject()
    const outsideDir = dirname(outsidePath)

    await symlink(outsideDir, join(cwd, 'src/escape-dir'))
    await symlink(outsidePath, join(cwd, 'src/escape-file.txt'))

    await expect(toolNamed(cwd, 'read').execute({ path: '../outside.txt' })).rejects.toThrow(/outside the project root/i)
    await expect(toolNamed(cwd, 'read').execute({ path: outsidePath })).rejects.toThrow(/outside the project root/i)
    await expect(toolNamed(cwd, 'read').execute({ path: 'src/escape-file.txt' })).rejects.toThrow(/outside the project root/i)
    await expect(toolNamed(cwd, 'ls').execute({ path: '..' })).rejects.toThrow(/outside the project root/i)
    await expect(toolNamed(cwd, 'ls').execute({ path: '/' })).rejects.toThrow(/outside the project root/i)
    await expect(toolNamed(cwd, 'ls').execute({ path: 'src/escape-dir' })).rejects.toThrow(/outside the project root/i)
    await expect(toolNamed(cwd, 'find').execute({ path: '..', pattern: '*.txt' })).rejects.toThrow(/outside the project root/i)
    await expect(toolNamed(cwd, 'grep').execute({ path: '..', pattern: 'outside' })).rejects.toThrow(/outside the project root/i)

    const found = String(await toolNamed(cwd, 'find').execute({ pattern: '**/*.txt' }))
    expect(found).not.toContain('outside.txt')
    expect(found).not.toContain('escape-file.txt')
  })

  it('rejects glob patterns that escape the project root', async () => {
    const { cwd, outsidePath } = await createProject()

    await expect(toolNamed(cwd, 'find').execute({ pattern: '../*.txt' })).rejects.toThrow(/pattern.*relative|project root/i)
    await expect(toolNamed(cwd, 'find').execute({ pattern: outsidePath })).rejects.toThrow(/pattern.*relative|project root/i)
    await expect(toolNamed(cwd, 'grep').execute({ glob: '../**/*.txt', pattern: 'outside' })).rejects.toThrow(/pattern.*relative|project root/i)
  })

  it('returns explicit empty messages when grep or find match nothing', async () => {
    const { cwd } = await createProject()

    const noMatches = String(await toolNamed(cwd, 'grep').execute({ pattern: 'DOES_NOT_EXIST' }))
    const noFiles = String(await toolNamed(cwd, 'find').execute({ pattern: '*.doesnotexist' }))

    expect(noMatches).toBe('No matches found')
    expect(noFiles).toBe('No files found matching pattern')
  })

  it('applies DEFAULT_IGNORE_PATTERNS in listFiles when ignore is omitted', async () => {
    const { cwd } = await createProject()

    const listed = await listFiles(cwd, { patterns: '**/*.txt' })

    expect(listed.some(path => path.endsWith('src/alpha/keep.txt'))).toBe(true)
    expect(listed.some(path => path.endsWith('vendor/generated/ignored.txt'))).toBe(false)
  })

  // https://github.com/alint-dev/alint/issues/113
  it('skips oversized and binary files before decoding in grep and rejects binary files in read (Issue #113)', async () => {
    const { cwd } = await createProject({ gitInit: true })

    // A sparse 1.2 GiB file would immediately fail with ERR_STRING_TOO_LONG or V8 OOM if read
    // before checking stat().size.
    const hugePath = join(cwd, 'src/huge.db')
    await writeFile(hugePath, '')
    await truncate(hugePath, 1_200_000_000)

    const binaryPath = join(cwd, 'src/small.bin')
    await writeFile(binaryPath, Buffer.from([
      0x53,
      0x51,
      0x4C,
      0x69,
      0x74,
      0x65,
      0x00,
      0x4E,
      0x45,
      0x45,
      0x44,
      0x4C,
      0x45,
    ]))

    const grepResult = await grepFiles(cwd, 'NEEDLE')
    expect(grepResult).toContain('src/alpha/keep.txt:1: alpha NEEDLE line')
    expect(grepResult).not.toContain('huge.db')
    expect(grepResult).not.toContain('small.bin')

    await expect(readFile(cwd, 'src/small.bin')).rejects.toThrow(/binary file/i)
    await expect(readFile(cwd, 'src/huge.db')).rejects.toThrow(/binary file/i)
  })

  // https://github.com/alint-dev/alint/issues/95
  it('uses local ignore rules inside a linked worktree (Issue #95)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'alint-worktree-'))
    const linked = join(root, '.claude/worktrees/wt')
    try {
      execFileSync('git', ['init', '-q'], { cwd: root })
      await writeFile(join(root, '.gitignore'), '.claude/worktrees/\n')
      execFileSync('git', ['add', '.gitignore'], { cwd: root })
      execFileSync('git', [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        'initial',
      ], { cwd: root })
      execFileSync('git', [
        'worktree',
        'add',
        '-q',
        '--detach',
        linked,
      ], { cwd: root })
      await writeFile(join(root, '.git/info/exclude'), 'shared.ts\n')
      await writeFile(join(linked, '.gitignore'), 'generated/\n')
      await mkdir(join(linked, 'src'))
      await writeFile(join(linked, 'src/.gitignore'), '*.ts\n!important.ts\n')

      const matcher = createIgnoreMatcher(linked)
      expect(await matcher.isIgnoredDirectory(linked)).toBe(false)
      expect(await matcher.isIgnoredDirectory(join(linked, 'src'))).toBe(false)
      expect(await matcher.isIgnoredDirectory(join(linked, 'generated'))).toBe(true)
      expect(await matcher.isIgnoredFile(join(linked, 'shared.ts'))).toBe(true)
      expect(await matcher.isIgnoredFile(join(linked, 'src/generated.ts'))).toBe(true)
      expect(await matcher.isIgnoredFile(join(linked, 'src/important.ts'))).toBe(false)
    }
    finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  // https://github.com/alint-dev/alint/issues/113
  it('honors .gitignore and extraIgnore across read, grep, find, and ls (Issue #113)', async () => {
    const { cwd } = await createProject({ gitInit: true })

    await mkdir(join(cwd, 'data'), { recursive: true })
    await mkdir(join(cwd, 'tmp'), { recursive: true })
    await mkdir(join(cwd, 'config-ignored'), { recursive: true })
    await writeFile(join(cwd, '.gitignore'), 'data/\ntmp/\n.env\n')
    await writeFile(join(cwd, '.env'), 'SECRET=NEEDLE\n')
    await writeFile(join(cwd, 'data/local.txt'), 'data NEEDLE\n')
    await writeFile(join(cwd, 'tmp/log.txt'), 'tmp NEEDLE\n')
    await writeFile(join(cwd, 'config-ignored/secret.txt'), 'config NEEDLE\n')

    const tools = createTools(cwd, {
      extraIgnore: ['config-ignored/**'],
    })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))

    const rootEntries = String(await byName.ls.execute({ path: '.' }))
    expect(rootEntries).not.toContain('data/')
    expect(rootEntries).not.toContain('tmp/')
    expect(rootEntries).not.toContain('.env')
    expect(rootEntries).not.toContain('config-ignored/')

    const found = String(await byName.find.execute({ pattern: '**/*' }))
    expect(found).not.toContain('data/local.txt')
    expect(found).not.toContain('tmp/log.txt')
    expect(found).not.toContain('.env')
    expect(found).not.toContain('config-ignored/secret.txt')

    const searched = String(await byName.grep.execute({ pattern: 'NEEDLE' }))
    expect(searched).toContain('src/alpha/keep.txt:1: alpha NEEDLE line')
    expect(searched).not.toContain('data/local.txt')
    expect(searched).not.toContain('tmp/log.txt')
    expect(searched).not.toContain('.env')
    expect(searched).not.toContain('config-ignored/secret.txt')

    await expect(byName.read.execute({ path: '.env' })).rejects.toThrow(/ignored/i)
    await expect(byName.read.execute({ path: 'data/local.txt' })).rejects.toThrow(/ignored/i)
    await expect(byName.read.execute({ path: 'config-ignored/secret.txt' })).rejects.toThrow(/ignored/i)

    // Explicit opt-out via gitignore: false still allows reading gitignored text files.
    const optOutRead = String(await readFile(cwd, 'data/local.txt', { gitignore: false }))
    expect(optOutRead).toContain('data NEEDLE')
  })

  it('enforces ignore rules across symlinks even when cwd is accessed through a symlink', async () => {
    const { cwd } = await createProject({ gitInit: true })
    const symlinkCwd = join(dirname(cwd), 'project-link')
    await symlink(cwd, symlinkCwd)

    await mkdir(join(cwd, 'secrets/nested/deep'), { recursive: true })
    await writeFile(join(cwd, '.gitignore'), 'secrets/\n.env\n')
    await writeFile(join(cwd, '.env'), 'SECRET=NEEDLE\n')
    await writeFile(join(cwd, 'secrets/nested/deep/key.txt'), 'secret NEEDLE\n')
    await writeFile(join(cwd, 'src/alpha/ignored-in-sub.txt'), 'sub NEEDLE\n')
    await writeFile(join(cwd, 'src/alpha/.gitignore'), 'ignored-in-sub.txt\n')

    await symlink(join(cwd, '.env'), join(cwd, 'src/env-alias.txt'))
    await symlink(join(cwd, 'secrets'), join(cwd, 'src/secrets-alias'))
    await symlink(join(cwd, 'src/alpha'), join(cwd, 'src/alpha-alias'))

    // File symlink pointing to an ignored file must be blocked even through a symlinked cwd.
    await expect(readFile(symlinkCwd, 'src/env-alias.txt')).rejects.toThrow(/ignored/i)
    expect(await grepFiles(symlinkCwd, 'NEEDLE', { path: 'src/env-alias.txt' })).toBe('No matches found')

    // Directory symlink pointing to an ignored directory must be blocked across ls, find, and grep.
    expect(await listDirectory(symlinkCwd, { path: 'src/secrets-alias' })).toBe('(empty directory)')
    expect(await findFiles(symlinkCwd, '**/*', { path: 'src/secrets-alias' })).toBe('No files found matching pattern')
    expect(await grepFiles(symlinkCwd, 'NEEDLE', { path: 'src/secrets-alias' })).toBe('No matches found')

    // Directory symlink pointing to a non-ignored directory must still enforce ignore rules on its children.
    expect(await listDirectory(symlinkCwd, { path: 'src/alpha-alias' })).not.toContain('ignored-in-sub.txt')
    expect(await findFiles(symlinkCwd, '**/*.txt', { path: 'src/alpha-alias' })).not.toContain('ignored-in-sub.txt')
    expect(await grepFiles(symlinkCwd, 'NEEDLE', { path: 'src/alpha-alias' })).not.toContain('ignored-in-sub.txt')

    // Subdirectories under an ignored directory pattern must also be ignored by ls.
    expect(await listDirectory(cwd, {
      extraIgnore: ['secrets/'],
      gitignore: false,
      path: 'secrets/nested',
    })).toBe('(empty directory)')
  })

  it('preserves missing trailing path segments in resolveContainedPath', async () => {
    const { cwd } = await createProject()
    const realRoot = await realpath(cwd)

    const singleMissing = await resolveContainedPath(cwd, 'src/missing.ts')
    expect(singleMissing.realPath).toBe(join(realRoot, 'src/missing.ts'))

    const deepMissing = await resolveContainedPath(cwd, 'missing/deep/file.ts')
    expect(deepMissing.realPath).toBe(join(realRoot, 'missing/deep/file.ts'))
  })

  it('stops emitting entries once maxBytes is reached in ls, find, and grep', async () => {
    const { cwd } = await createProject()
    await mkdir(join(cwd, 'bytes'), { recursive: true })
    await writeFile(join(cwd, 'bytes/a.txt'), 'a\n')
    await writeFile(join(cwd, 'bytes/b-very-long-filename-exceeding-budget.txt'), 'b\n')
    await writeFile(join(cwd, 'bytes/c.txt'), 'c\n')

    const lsOut = await listDirectory(cwd, { maxBytes: 12, path: 'bytes' })
    expect(lsOut).toContain('a.txt')
    expect(lsOut).not.toContain('c.txt')
    expect(lsOut).toContain('12B limit reached')

    const findOut = await findFiles(cwd, '*.txt', { maxBytes: 24, path: 'bytes' })
    expect(findOut).toContain('bytes/a.txt')
    expect(findOut).not.toContain('bytes/c.txt')
    expect(findOut).toContain('24B limit reached')

    await writeFile(join(cwd, 'bytes/ctx.txt'), `NEEDLE ${'x'.repeat(40)}\nok\n`)
    const grepOut = await grepFiles(cwd, 'NEEDLE', {
      context: 1,
      maxBytes: 30,
      path: 'bytes/ctx.txt',
    })
    expect(grepOut).not.toContain('bytes/ctx.txt-2- ok')
    expect(grepOut).toContain('30B limit reached')
  })
})

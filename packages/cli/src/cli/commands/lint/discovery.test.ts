import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { join } from 'pathe'
import { expect, it } from 'vitest'

import { createGitignoreFilter, isGitignoredDirectory } from './discovery'

// https://github.com/alint-dev/alint/issues/95
it('keeps an ignored checkout out of parent walks but accepts it as the working directory (Issue #95)', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'alint-discovery-'))
  const checkout = join(parent, 'nested')
  try {
    await mkdir(join(checkout, '.git'), { recursive: true })
    await writeFile(join(parent, '.gitignore'), 'nested/\n')
    const filter = createGitignoreFilter([
      {
        ignore: { gitignore: true },
      },
    ])

    expect(await isGitignoredDirectory(filter, parent, checkout)).toBe(true)
    expect(await isGitignoredDirectory(filter, checkout, checkout)).toBe(false)
  }
  finally {
    await rm(parent, { force: true, recursive: true })
  }
})

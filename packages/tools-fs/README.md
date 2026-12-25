# `@alint-js/tools-fs`

Shared filesystem `AgentTool`s for alint plugins whose rules let an agent explore a project.
`createTools(cwd, options?)` returns four `pi-agent`-aligned tools, all contained inside `cwd`
(enforcing `realpath` symlink checks, `.gitignore`, and project ignore patterns) and reporting
paths relative to `cwd`:

- `read` — stream a UTF-8 text file with optional 1-indexed `offset` / `limit`, rejecting binary and ignored files and truncating at `2000` lines or `50KB` with continuation hints.
- `grep` — search file contents by regex or literal substring (with optional `path`, `glob`, `ignoreCase`, `literal`, `context`, `limit`), skipping oversized and binary files before decoding and capping output at `100` matches / `50KB` / `500` chars per line.
- `find` — find files by relative glob pattern while pruning ignored directories and skipping symlinks, capped at `1000` results / `50KB`.
- `ls` — list direct directory entries sorted alphabetically with `/` suffixes for directories, skipping ignored entries and symlinks, capped at `500` entries / `50KB`.

## Usage

```ts
import { createTools, DEFAULT_IGNORE_PATTERNS } from '@alint-js/tools-fs'

// Default ignores (DEFAULT_IGNORE_PATTERNS + .gitignore) plus project config ignores:
const tools = createTools(ctx.cwd, {
  extraIgnore: ctx.ignore?.patterns,
  gitignore: ctx.ignore?.gitignore,
  lineNumbers: true,
})

// Extend the built-in glob ignores explicitly:
const py = createTools(ctx.cwd, {
  ignore: [...DEFAULT_IGNORE_PATTERNS, '**/.venv/**'],
})

// Replace the built-in glob ignores (still respects .gitignore unless gitignore: false):
const bare = createTools(ctx.cwd, {
  ignore: ['**/generated/**'],
})
```

`options.ignore` **replaces** the built-in globs (`**/.git/**`, `**/build/**`, `**/dist/**`, `**/node_modules/**`, `**/vendor/**`);
use `options.extraIgnore` or spread `DEFAULT_IGNORE_PATTERNS` to extend them instead.
Nested `.gitignore` files are honored by default (`gitignore: true`) across all four tools, including `read`.

The underlying functions (`readFile`, `grepFiles`, `findFiles`, `listDirectory`, `listFiles`, `walkFiles`, `truncateHead`, `truncateLine`) are exported as well.

## When to use

- **Use** when a `ctx.agent` rule needs read-only filesystem exploration (`read`, `grep`, `find`, `ls`) bounded to the project root.

## When not to use

- **Don't** for a single structured model judgement without an agent loop, or when you need language-server / AST symbol indexing instead of text search.

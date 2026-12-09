# 🔍 LogLens

Find every `console.log` in your workspace, flag the ones leaking sensitive data, convert them to your logger, and delete or comment the rest before you ship.

![LogLens Console Logs panel with editor highlights and hover quick actions](media/demo-panel.png)

![Animated demo: triage sensitive logs, then convert to logger](media/demo.gif)

## Features

- **Console Logs panel** (LogLens icon in the activity bar) — every `console.*` call in the workspace. Click one to jump straight to the line.
  - **Filter** by file name, method, snippet text, or line number (toolbar 🔽 or `LogLens: Filter Logs…`)
  - **Group by** file, method, or severity (`LogLens: Group Logs By…`, or the `logLens.treeGroupBy` setting)
- **One-click cleanup**
  - *Delete All* — remove every log in the workspace as a single undoable edit (`Ctrl+Z` brings them back), with a preview list first
  - *Delete Selected Logs…* — pick a scope first: all logs, specific methods, specific files, specific folders, or only Git-changed files — then preview before deleting
  - *Delete Logs in Selection* — remove just the logs inside your current selection
  - *Delete in File* / *Delete at Cursor* / per-group delete from the tree
  - Deletion is statement-aware: multi-line calls are removed whole, and a call that owns its line takes the line with it (no litter of blank lines)
- **Toggle logs in a file** — comment out every log (`// console.log(...)`), run the command again to uncomment them. Great for "silence but keep for later".
- **Ignore intentional logs** — with directives, respected everywhere (panel, highlights, delete):
  ```js
  console.log('keep me'); // loglens-ignore

  // loglens-ignore-next-line
  console.log('keep me too');
  ```
  Plus `// loglens-disable-file` / `/* loglens-disable-file */` for a whole file, and `eslint-disable(-next-line) no-console` is honored too.
- **Hover quick actions** — hover any log call for Delete / Comment / Ignore / Copy snippet links. Optional per-log CodeLens actions too (`logLens.codeLensPerLog`).
- **Editor highlights** — logs are tinted in the editor and marked in the scrollbar: 🔴 error, 🟡 warn, grey anything else.
- **Problems panel (optional)** — publish logs as diagnostics (`logLens.diagnostics`, or the `LogLens: Toggle Problems Diagnostics…` command). `console.error` is nudged one severity level up.
- **Sensitive-data detector 🔐** — calls that may print passwords, tokens, API keys, cookies, auth headers, session ids, etc. are flagged in the panel (lock icon), editor (purple highlight), status bar, and diagnostics. Group the panel by *sensitivity* to triage them first; `logLens.sensitivePatterns` adds your own regex/literal patterns.
- **Convert to logger 🪵** — rewrite `console.*` calls to your logger (`log`→`debug`, `error`→`error`, …) per call (hover/tree), per file, or workspace-wide with preview. The logger import is inserted automatically when missing (configurable via `logLens.loggerName` / `logLens.loggerImport` / `logLens.loggerImportPath` / `logLens.loggerLevelMap`). Only standalone statement calls are converted; `debugger` and nested/value uses are skipped.
- **Team/CI tooling** — `LogLens: Export Log Report…` (JSON/Markdown/CSV), `LogLens: Generate ESLint Config Snippet…` (flat or legacy `no-console` config honoring your `logLens.methods`), and `LogLens: Generate Pre-commit Hook…` (Husky or Git hook that blocks newly staged console logs; `// loglens-ignore` exempts a line).
- **Status bar** — live count, e.g. `🔍 LogLens: 12 in 3 files 🔐 2 ⛔ 1`.
- **AST scanner** (TypeScript compiler API) — parses real syntax, so `console.log` inside strings/comments/templates is *not* reported, while `console?.log(...)`, bracket-access `console['info']`, `window.console.log(...)`, `globalThis.console.log(...)`, and aliases (`const c = console; c.log(...)`, `const { log } = console`, `const log = console.log`) *are*. A legacy text scanner remains available via `logLens.parser: "text"`.
- **Framework files** — `.vue`, `.svelte`, `.astro`, and `.mdx` are supported: only script blocks (Vue/Svelte `<script>`, Astro frontmatter + `<script>`, MDX code fences/imports) are scanned, with offsets mapped exactly back to the file.
- **Live updates + fast scans** — files changed outside VS Code (git, codegen) update the panel incrementally via a file watcher; full scans are parallelized (`logLens.scanConcurrency`), bounded (`logLens.maxFiles`), show progress, and are cancellable — cancelling keeps your previous results.

## Settings

| Setting | Default | Description |
|---|---|---|
| `logLens.methods` | `log, debug, info, dir, table, trace` | Which `console.*` methods count as logs. Add `warn`/`error` if you want those cleaned too — they're kept by default so real error logging survives. |
| `logLens.includeDebugger` | `false` | Also flag standalone `debugger;` statements. |
| `logLens.decorations` | `true` | Highlight log calls in the editor. |
| `logLens.codeLens` | `true` | Show delete/comment actions above the first log in a file. |
| `logLens.codeLensPerLog` | `false` | Also show delete/comment/ignore CodeLens actions on every individual log line. |
| `logLens.hoverActions` | `true` | Show quick actions in the hover tooltip over a log call. |
| `logLens.exclude` | `[]` | Glob patterns for files to skip, e.g. `**/*.generated.ts`. `search.exclude` and `files.exclude` are honored as well. |
| `logLens.ignoreTestFiles` | `false` | Skip test/spec files and `__tests__`/`test`/`tests`/`spec`/`specs` folders. |
| `logLens.treeGroupBy` | `file` | Group the panel by `file`, `method`, `severity`, or `sensitive`. |
| `logLens.diagnostics` | `off` | Publish logs in the Problems panel at the chosen severity (`off`/`hint`/`information`/`warning`/`error`). |
| `logLens.parser` | `ast` | `ast` = TypeScript compiler API parser; `text` = legacy string-aware scanner fallback. |
| `logLens.maxFiles` | `2000` | Max files per workspace scan (`0` = unlimited). |
| `logLens.scanConcurrency` | `8` | Parallel file reads during a scan. |
| `logLens.watchExternal` | `true` | Watch files changed outside VS Code and update results incrementally. |
| `logLens.sensitiveDetection` | `true` | Flag log calls that may print sensitive data. |
| `logLens.sensitivePatterns` | `[]` | Extra sensitive patterns (regex sources or literals). |
| `logLens.loggerName` | `logger` | Logger expression for conversions, e.g. `loggers.app`. |
| `logLens.loggerImport` | `""` | Full import/require statement to insert when needed (wins over the path). |
| `logLens.loggerImportPath` | `""` | Module path used to build `import { logger } from '...'` (prompted if empty). |
| `logLens.loggerLevelMap` | `{}` | Per-method level overrides for conversion, e.g. `{ "log": "info" }`. |

Supported files: `.js .jsx .ts .tsx .mjs .cjs .mts .cts .vue .svelte .astro .mdx` (skips `node_modules`, `dist`, `build`, `.next`, etc., plus your exclude settings).

## Commands

- `LogLens: Refresh Logs`
- `LogLens: Show Logs`
- `LogLens: Delete All Console Logs in Workspace`
- `LogLens: Delete Selected Logs…`
- `LogLens: Delete Logs in Selection`
- `LogLens: Delete Console Logs in File`
- `LogLens: Delete Log at Cursor`
- `LogLens: Comment Log at Cursor`
- `LogLens: Ignore Log at Cursor`
- `LogLens: Copy Log Snippet`
- `LogLens: Toggle (Comment/Uncomment) Logs in File`
- `LogLens: Filter Logs…` / `LogLens: Clear Filter`
- `LogLens: Group Logs By…`
- `LogLens: Toggle Problems Diagnostics…`
- `LogLens: Convert Log to Logger at Cursor`
- `LogLens: Convert Logs in File to Logger`
- `LogLens: Convert All Logs to Logger…`
- `LogLens: Export Log Report…`
- `LogLens: Generate ESLint Config Snippet…`
- `LogLens: Generate Pre-commit Hook…`

## Keyboard shortcuts

| Shortcut | Command |
|---|---|
| `Ctrl+Alt+L` (`Cmd+Alt+L`) | LogLens: Show Logs |
| `Ctrl+Alt+Backspace` | LogLens: Delete Log at Cursor |
| `Ctrl+Alt+Shift+T` | LogLens: Toggle (Comment/Uncomment) Logs in File |
| `Ctrl+Alt+Shift+M` | LogLens: Convert Log to Logger at Cursor |
| `Ctrl+Alt+Shift+F` | LogLens: Filter Logs… |

On first install, the **Get started with LogLens** walkthrough (Help → Welcome) guides you through scanning, triaging sensitive logs, cleanup, conversion, reports, and guardrails.

See [CHANGELOG.md](CHANGELOG.md) for release notes.

## Run it

```bash
npm install
npm run compile
npm test   # scanner + pattern unit tests (plain Node, no VS Code needed)
```

Press **F5** in VS Code (launch config opens the `examples/` folder) and open `examples/sample-app.js`.

## Package a `.vsix`

```bash
npm run package
```

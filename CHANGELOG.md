# Changelog

All notable changes to LogLens are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## 1.0.0 — 2026-12-09

Marketplace polish release.

### Added
- Dedicated 128×128 marketplace icon and gallery banner
- Demo visuals in the README
- Welcome walkthrough ("Get started with LogLens") with guided steps
- Default keybindings:
  - `Ctrl+Alt+L` / `Cmd+Alt+L` — Show Logs
  - `Ctrl+Alt+Backspace` — Delete Log at Cursor
  - `Ctrl+Alt+Shift+T` — Toggle Logs in File
  - `Ctrl+Alt+Shift+M` — Convert Log to Logger at Cursor
  - `Ctrl+Alt+Shift+F` — Filter Logs
- `LICENSE` (MIT)

## 0.4.0

### Added
- Sensitive-data detector: flags logs that may print passwords, tokens, API
  keys, cookies, auth headers, and similar data (panel lock icons, purple
  editor highlights, status-bar count, diagnostics, "By sensitivity" grouping,
  custom `logLens.sensitivePatterns`)
- Convert to logger: per-call, per-file, and workspace-wide conversion with
  preview, automatic logger import management, and configurable level mapping
  (`logLens.loggerName`, `logLens.loggerImport`, `logLens.loggerImportPath`,
  `logLens.loggerLevelMap`)
- Team/CI tooling: report export (JSON/Markdown/CSV), ESLint `no-console`
  config snippet generation (flat and legacy), and Husky/Git pre-commit hook
  generation

## 0.3.0

### Added
- AST-based parser using the TypeScript compiler API (optional chaining,
  bracket access, `window.console`, console aliases); legacy text scanner
  kept as `logLens.parser: "text"` fallback
- Framework file support: `.vue`, `.svelte`, `.astro`, `.mdx` script blocks
- Filesystem watcher for external changes (git, code generators)
- Bounded, parallelized, cancellable workspace scans with progress
  (`logLens.maxFiles`, `logLens.scanConcurrency`)

## 0.2.0

### Added
- Ignore directives (`// loglens-ignore`, `// loglens-ignore-next-line`,
  `// loglens-disable-file`, ESLint `no-console` disables)
- Exclude globs (`logLens.exclude`, `search.exclude`/`files.exclude` honored)
  and optional test-file skipping
- Panel filtering and grouping by file/method/severity
- Selective delete with preview (methods, files, folders, Git-changed files)
  and delete-in-selection
- Optional Problems-panel diagnostics
- Hover quick actions and optional per-log CodeLens actions

## 0.1.0

### Added
- Initial release: workspace `console.*` panel grouped by file, editor
  decorations and CodeLens, status-bar counts, delete all/in-file/at-cursor,
  and comment/uncomment toggling

import * as vscode from 'vscode';
import { findCommentedConsoleMarkers, LogCall, parseLogCalls, ParserKind } from './scanner';
import { isTestPath, matchesAnyPattern, normalizePath } from './patterns';
import { isValidLoggerExpression, LoggerOptions, transformTextForLogger } from './loggerConvert';

export interface FileLogs {
  uri: vscode.Uri;
  fileName: string;
  relativePath: string;
  calls: LogCall[];
  /** Offset of the first character of each line (for cheap position math). */
  lineStarts: number[];
}

export interface LogEntry {
  file: FileLogs;
  call: LogCall;
}

export interface LogCounts {
  total: number;
  errors: number;
  warnings: number;
  sensitive: number;
  files: number;
}

const SUPPORTED_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts',
  '.vue', '.svelte', '.astro', '.mdx',
]);

export const SCAN_GLOB = '**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,vue,svelte,astro,mdx}';

export interface ScanOptions {
  onProgress?: (scanned: number, total: number) => void;
  isCancelled?: () => boolean;
}

const IGNORED_SEGMENTS = new Set([
  'node_modules', '.git', 'out', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.svelte-kit', 'vendor', '.turbo',
]);

function excludedPatternsFor(uri: vscode.Uri): string[] {
  const patterns = new Set<string>();

  const addObjectPatterns = (value: unknown): void => {
    if (value && typeof value === 'object') {
      for (const [pattern, enabled] of Object.entries(value as Record<string, unknown>)) {
        if (enabled === true) { patterns.add(pattern); }
      }
    }
  };

  try {
    const custom = vscode.workspace.getConfiguration('logLens', uri).get<string[]>('exclude', []);
    for (const pattern of custom) { patterns.add(pattern); }
    addObjectPatterns(vscode.workspace.getConfiguration('search', uri).get('exclude'));
    addObjectPatterns(vscode.workspace.getConfiguration('files', uri).get('exclude'));
  } catch {
    // Configuration can be unavailable for special schemes; fall back to built-ins.
  }
  return [...patterns];
}

export function isSupportedUri(uri: vscode.Uri): boolean {
  if (uri.scheme !== 'file') { return false; }
  if (uri.fsPath.split(/[\\/]/).some((part) => IGNORED_SEGMENTS.has(part))) { return false; }
  const dot = uri.fsPath.lastIndexOf('.');
  if (dot <= 0 || !SUPPORTED_EXTENSIONS.has(uri.fsPath.slice(dot).toLowerCase())) { return false; }

  const relativePath = normalizePath(vscode.workspace.asRelativePath(uri, false));
  const config = vscode.workspace.getConfiguration('logLens', uri);
  if (config.get<boolean>('ignoreTestFiles', false) && isTestPath(relativePath)) {
    return false;
  }

  const patterns = excludedPatternsFor(uri);
  return !matchesAnyPattern(relativePath, patterns) &&
    !matchesAnyPattern(normalizePath(uri.fsPath), patterns);
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') { starts.push(i + 1); }
  }
  return starts;
}

function positionAtOffset(starts: number[], offset: number): vscode.Position {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (starts[mid] <= offset) { lo = mid; } else { hi = mid - 1; }
  }
  return new vscode.Position(lo, offset - starts[lo]);
}

export class LogLensService {
  private cache = new Map<string, FileLogs>();
  /** True when the last scan stopped early because of `logLens.maxFiles`. */
  scanTruncated = false;
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  dispose(): void {
    this._onDidChange.dispose();
  }

  methods(): Set<string> {
    const configured = vscode.workspace.getConfiguration('logLens').get<string[]>('methods', [
      'log', 'debug', 'info', 'dir', 'table', 'trace',
    ]);
    return new Set(configured);
  }

  includeDebugger(): boolean {
    return vscode.workspace.getConfiguration('logLens').get<boolean>('includeDebugger', false);
  }

  parser(): ParserKind {
    return vscode.workspace.getConfiguration('logLens').get<ParserKind>('parser', 'ast');
  }

  sensitiveDetection(): boolean {
    return vscode.workspace.getConfiguration('logLens').get<boolean>('sensitiveDetection', true);
  }

  sensitivePatterns(): string[] {
    return vscode.workspace.getConfiguration('logLens').get<string[]>('sensitivePatterns', []);
  }

  loggerOptions(overrides: Partial<LoggerOptions> = {}): LoggerOptions {
    const config = vscode.workspace.getConfiguration('logLens');
    const rawMap = config.get<Record<string, unknown>>('loggerLevelMap', {});
    const levelMap: Record<string, string> = {};
    if (rawMap && typeof rawMap === 'object') {
      for (const [method, level] of Object.entries(rawMap)) {
        if (typeof level === 'string') { levelMap[method] = level; }
      }
    }
    return {
      name: config.get<string>('loggerName', 'logger'),
      importPath: config.get<string>('loggerImportPath', ''),
      importStatement: config.get<string>('loggerImport', ''),
      levelMap,
      ...overrides,
    };
  }

  parse(text: string, uri?: vscode.Uri): LogCall[] {
    return parseLogCalls(text, this.methods(), this.includeDebugger(), {
      fileName: uri?.fsPath ?? 'file.ts',
      parser: this.parser(),
      sensitiveDetection: this.sensitiveDetection(),
      sensitivePatterns: this.sensitivePatterns(),
    });
  }

  private fire(): void {
    this._onDidChange.fire();
  }

  private async readText(uri: vscode.Uri): Promise<string | undefined> {
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
    if (open) { return open.getText(); }
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      return undefined;
    }
  }

  private store(uri: vscode.Uri, text: string, target: Map<string, FileLogs> = this.cache): void {
    const calls = this.parse(text, uri);
    if (calls.length === 0) {
      target.delete(uri.fsPath);
      return;
    }
    target.set(uri.fsPath, {
      uri,
      fileName: uri.fsPath.split(/[\\/]/).pop() ?? uri.fsPath,
      relativePath: vscode.workspace.asRelativePath(uri, false),
      calls,
      lineStarts: lineStartsOf(text),
    });
  }

  async refreshFile(uri: vscode.Uri): Promise<void> {
    if (!isSupportedUri(uri)) { return; }
    const text = await this.readText(uri);
    if (text === undefined) {
      this.cache.delete(uri.fsPath);
    } else {
      this.store(uri, text);
    }
    this.fire();
  }

  removeUri(fsPath: string): void {
    if (this.cache.delete(fsPath)) { this.fire(); }
  }

  updateDocument(document: vscode.TextDocument): void {
    if (!isSupportedUri(document.uri)) { return; }
    this.store(document.uri, document.getText());
    this.fire();
  }

  /**
   * Full workspace scan into a fresh cache (swapped in on completion, so a
   * cancelled scan keeps the previous results). Bounded by
   * `logLens.maxFiles` and parallelized by `logLens.scanConcurrency`.
   */
  async scanWorkspace(options: ScanOptions = {}): Promise<number> {
    const folders = vscode.workspace.workspaceFolders;
    this.scanTruncated = false;
    if (!folders?.length) {
      this.cache = new Map();
      this.fire();
      return 0;
    }

    const config = vscode.workspace.getConfiguration('logLens');
    const maxFilesRaw = config.get<number>('maxFiles', 2000);
    const maxFiles = maxFilesRaw > 0 ? Math.floor(maxFilesRaw) : undefined;
    const concurrency = Math.max(1, Math.min(32, Math.floor(config.get<number>('scanConcurrency', 8)) || 1));

    const found = maxFiles !== undefined
      ? await vscode.workspace.findFiles(SCAN_GLOB, '**/node_modules/**', maxFiles)
      : await vscode.workspace.findFiles(SCAN_GLOB, '**/node_modules/**');
    this.scanTruncated = maxFiles !== undefined && found.length >= maxFiles;

    const supported = found.filter((uri) => isSupportedUri(uri));
    if (options.isCancelled?.()) { return this.cache.size; }

    const next = new Map<string, FileLogs>();
    let index = 0;
    let done = 0;
    let cancelled = false;

    const worker = async (): Promise<void> => {
      while (index < supported.length) {
        if (options.isCancelled?.()) { cancelled = true; return; }
        const uri = supported[index++];
        const text = await this.readText(uri);
        if (text !== undefined) { this.store(uri, text, next); }
        done++;
        if (options.onProgress && (done % 25 === 0 || done === supported.length)) {
          options.onProgress(done, supported.length);
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, supported.length) }, () => worker()),
    );

    if (cancelled) { return this.cache.size; }
    this.cache = next;
    this.fire();
    return this.cache.size;
  }

  getFiles(): FileLogs[] {
    return [...this.cache.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  }

  getFile(uri: vscode.Uri): FileLogs | undefined {
    return this.cache.get(uri.fsPath);
  }

  /** Current text of a file (open buffer if available, otherwise disk). */
  async getText(uri: vscode.Uri): Promise<string | undefined> {
    return this.readText(uri);
  }

  /** Every live log call across the workspace, flattened. */
  getEntries(): LogEntry[] {
    const entries: LogEntry[] = [];
    for (const file of this.getFiles()) {
      for (const call of file.calls) {
        entries.push({ file, call });
      }
    }
    return entries;
  }

  /** Re-find the call starting at `start` in the file's current text. */
  async getCallAt(uri: vscode.Uri, start: number): Promise<LogCall | undefined> {
    const text = await this.readText(uri);
    if (text === undefined) { return undefined; }
    return this.parse(text, uri).find((call) => call.start === start);
  }

  getCounts(): LogCounts {
    let total = 0;
    let errors = 0;
    let warnings = 0;
    let sensitive = 0;
    for (const file of this.cache.values()) {
      for (const call of file.calls) {
        total++;
        if (call.method === 'error' || call.method === 'assert') { errors++; }
        else if (call.method === 'warn') { warnings++; }
        if (call.sensitive && call.sensitive.length > 0) { sensitive++; }
      }
    }
    return { total, errors, warnings, sensitive, files: this.cache.size };
  }

  /** Build the edits that delete the given calls from `text`. */
  private deletionEdits(text: string, calls: LogCall[]): vscode.TextEdit[] {
    const starts = lineStartsOf(text);
    const edits: vscode.TextEdit[] = [];
    const sorted = [...calls].sort((a, b) => b.start - a.start);
    for (const call of sorted) {
      const lineStart = call.start === 0 ? 0 : text.lastIndexOf('\n', call.start - 1) + 1;
      const newlineIndex = text.indexOf('\n', call.end);
      const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
      const before = text.slice(lineStart, call.start).trim();
      const after = text.slice(call.end, lineEnd).trim();
      // The statement owns its line(s): remove the whole line(s), newline included.
      const ownsLine = before === '' && after === '';
      const range = new vscode.Range(
        positionAtOffset(starts, ownsLine ? lineStart : call.start),
        positionAtOffset(starts, ownsLine ? (newlineIndex === -1 ? text.length : newlineIndex + 1) : call.end),
      );
      edits.push(vscode.TextEdit.delete(range));
    }
    return edits;
  }

  async deleteCalls(uri: vscode.Uri, calls: LogCall[]): Promise<boolean> {
    if (calls.length === 0) { return true; }
    const text = await this.readText(uri);
    if (text === undefined) { return false; }
    const callsInText = this.parse(text, uri);
    const wanted = callsInText.filter((fresh) =>
      calls.some((c) => c.start === fresh.start && c.method === fresh.method));
    const targets = wanted.length > 0 ? wanted : calls;
    const edit = new vscode.WorkspaceEdit();
    edit.set(uri, this.deletionEdits(text, targets));
    const applied = await vscode.workspace.applyEdit(edit);
    if (applied) { await this.refreshFile(uri); }
    return applied;
  }

  async deleteInFile(uri: vscode.Uri): Promise<number> {
    const file = this.getFile(uri);
    if (!file) {
      await this.refreshFile(uri);
      const refreshed = this.getFile(uri);
      if (!refreshed) { return 0; }
      return (await this.deleteCalls(uri, refreshed.calls)) ? refreshed.calls.length : 0;
    }
    const ok = await this.deleteCalls(uri, file.calls);
    return ok ? file.calls.length : 0;
  }

  /**
   * Delete specific log entries (a subset of a file's calls) as one
   * undoable workspace edit. Entries are re-matched against current
   * file contents by start offset + method. Returns the number deleted.
   */
  async deleteEntries(entries: LogEntry[]): Promise<number> {
    if (entries.length === 0) { return 0; }
    const byUri = new Map<string, { uri: vscode.Uri; starts: Array<{ start: number; method: string }> }>();
    for (const entry of entries) {
      const key = entry.file.uri.fsPath;
      const group = byUri.get(key) ?? { uri: entry.file.uri, starts: [] };
      group.starts.push({ start: entry.call.start, method: entry.call.method });
      byUri.set(key, group);
    }

    const edit = new vscode.WorkspaceEdit();
    let planned = 0;
    for (const group of byUri.values()) {
      const text = await this.readText(group.uri);
      if (text === undefined) { continue; }
      const wanted = this.parse(text, group.uri).filter((fresh) =>
        group.starts.some((s) => s.start === fresh.start && s.method === fresh.method));
      if (wanted.length === 0) { continue; }
      planned += wanted.length;
      edit.set(group.uri, this.deletionEdits(text, wanted));
    }
    if (planned === 0 || edit.size === 0) { return 0; }

    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) { return 0; }
    for (const group of byUri.values()) { await this.refreshFile(group.uri); }
    return planned;
  }

  /**
   * Convert specific log entries to logger calls (inserting the logger
   * import where needed) as one undoable workspace edit.
   * Returns the number of calls converted.
   */
  async convertEntries(entries: LogEntry[], options: LoggerOptions): Promise<number> {
    if (entries.length === 0 || !isValidLoggerExpression(options.name)) { return 0; }
    const byUri = new Map<string, { uri: vscode.Uri; starts: Array<{ start: number; method: string }> }>();
    for (const entry of entries) {
      const key = entry.file.uri.fsPath;
      const group = byUri.get(key) ?? { uri: entry.file.uri, starts: [] };
      group.starts.push({ start: entry.call.start, method: entry.call.method });
      byUri.set(key, group);
    }

    const edit = new vscode.WorkspaceEdit();
    let planned = 0;
    const touched: vscode.Uri[] = [];
    for (const group of byUri.values()) {
      const text = await this.readText(group.uri);
      if (text === undefined) { continue; }
      const wanted = this.parse(text, group.uri).filter((fresh) =>
        group.starts.some((s) => s.start === fresh.start && s.method === fresh.method));
      if (wanted.length === 0) { continue; }
      const transformed = transformTextForLogger(text, group.uri.fsPath, wanted, options);
      if (transformed.count === 0 || transformed.text === text) { continue; }
      const starts = lineStartsOf(text);
      const fullRange = new vscode.Range(
        new vscode.Position(0, 0),
        positionAtOffset(starts, text.length),
      );
      edit.set(group.uri, [vscode.TextEdit.replace(fullRange, transformed.text)]);
      planned += transformed.count;
      touched.push(group.uri);
    }
    if (planned === 0 || edit.size === 0) { return 0; }

    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) { return 0; }
    for (const uri of touched) { await this.refreshFile(uri); }
    return planned;
  }

  /** Convert specific calls in one file to logger calls. */
  async convertCalls(uri: vscode.Uri, calls: LogCall[], options: LoggerOptions): Promise<number> {
    await this.refreshFile(uri);
    const file = this.getFile(uri);
    if (!file) { return 0; }
    const entries: LogEntry[] = calls.map((call) => ({ file, call }));
    return this.convertEntries(entries, options);
  }

  /** Convert every log call in a file to logger calls. */
  async convertInFile(uri: vscode.Uri, options: LoggerOptions): Promise<number> {
    await this.refreshFile(uri);
    const file = this.getFile(uri);
    if (!file) { return 0; }
    return this.convertEntries(file.calls.map((call) => ({ file, call })), options);
  }

  /** Insert an ignore directive for the call at `start`. Returns success. */
  async ignoreCallAt(uri: vscode.Uri, start: number): Promise<boolean> {
    const text = await this.readText(uri);
    if (text === undefined) { return false; }
    const call = this.parse(text, uri).find((candidate) => candidate.start === start);
    if (!call) { return false; }

    const starts = lineStartsOf(text);
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    const edit = new vscode.WorkspaceEdit();
    if (call.startLine === call.endLine) {
      // Single-line call: trailing directive on the same line.
      edit.set(uri, [vscode.TextEdit.insert(positionAtOffset(starts, call.end), ' // loglens-ignore')]);
    } else {
      // Multi-line call: a directive line above it works for every line.
      edit.set(uri, [vscode.TextEdit.insert(
        positionAtOffset(starts, starts[call.startLine]),
        `// loglens-ignore-next-line${newline}`,
      )]);
    }
    const applied = await vscode.workspace.applyEdit(edit);
    if (applied) { await this.refreshFile(uri); }
    return applied;
  }

  /** Comment out the single call at `start`. Returns success. */
  async commentCallAt(uri: vscode.Uri, start: number): Promise<boolean> {
    const call = await this.getCallAt(uri, start);
    if (!call) { return false; }
    return this.commentCalls(uri, [call]);
  }

  /** Delete the given files' logs as a single undoable workspace edit. */
  async deleteInFiles(files: FileLogs[]): Promise<boolean> {
    const edit = new vscode.WorkspaceEdit();
    for (const file of files) {
      const text = await this.readText(file.uri);
      if (text === undefined) { continue; }
      const fresh = this.parse(text, file.uri);
      for (const textEdit of this.deletionEdits(text, fresh)) {
        edit.set(file.uri, [...(edit.get(file.uri) ?? []), textEdit]);
      }
    }
    if (edit.size === 0) { return true; }
    const applied = await vscode.workspace.applyEdit(edit);
    if (applied) {
      for (const file of files) { await this.refreshFile(file.uri); }
    }
    return applied;
  }

  /** Prefix every line touched by the given calls with `// `. */
  async commentCalls(uri: vscode.Uri, calls: LogCall[]): Promise<boolean> {
    const text = await this.readText(uri);
    if (text === undefined) { return false; }
    const starts = lineStartsOf(text);
    const lines = new Set<number>();
    for (const call of calls) {
      for (let line = call.startLine; line <= call.endLine; line++) { lines.add(line); }
    }
    const edit = new vscode.WorkspaceEdit();
    const edits = [...lines]
      .sort((a, b) => b - a)
      .map((line) => vscode.TextEdit.insert(new vscode.Position(line, 0), '// '));
    edit.set(uri, edits);
    const applied = await vscode.workspace.applyEdit(edit);
    if (applied) { await this.refreshFile(uri); }
    return applied;
  }

  /**
   * Comment all live logs in a file, or — when there are none — uncomment
   * previously commented-out ones. Returns a human-readable result.
   */
  async toggleInFile(uri: vscode.Uri): Promise<string> {
    const text = await this.readText(uri);
    if (text === undefined) { return 'Could not read that file.'; }
    const live = this.parse(text, uri);
    if (live.length > 0) {
      const ok = await this.commentCalls(uri, live);
      return ok ? `Commented out ${live.length} log${live.length === 1 ? '' : 's'}.` : 'Failed to comment logs.';
    }
    const markers = findCommentedConsoleMarkers(text);
    if (markers.length === 0) { return 'No console logs found in this file.'; }
    const starts = lineStartsOf(text);
    const edit = new vscode.WorkspaceEdit();
    edit.set(uri, markers.map((m) => vscode.TextEdit.delete(new vscode.Range(
      positionAtOffset(starts, m.start),
      positionAtOffset(starts, m.end),
    ))));
    const applied = await vscode.workspace.applyEdit(edit);
    if (applied) { await this.refreshFile(uri); }
    // One marker per commented call's first line; multi-line calls restored as a block.
    return `Uncommented ${markers.length} log line${markers.length === 1 ? '' : 's'}.`;
  }
}

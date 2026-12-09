import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as path from 'path';
import { isSupportedUri, LogEntry, LogLensService, SCAN_GLOB } from './service';
import { LogCall, severityFor } from './scanner';
import { LogsTreeProvider, LogNode, TreeGroupBy } from './treeProvider';
import { isValidLoggerExpression, LoggerOptions, loggerLevelFor } from './loggerConvert';
import {
  buildEslintFlatConfig,
  buildEslintLegacyConfig,
  buildGitHookAppend,
  buildPreCommitHook,
  buildReportCsv,
  buildReportJson,
  buildReportMarkdown,
} from './tooling';

const LANGUAGE_SELECTOR: vscode.DocumentSelector = [
  { scheme: 'file', language: 'javascript' },
  { scheme: 'file', language: 'javascriptreact' },
  { scheme: 'file', language: 'typescript' },
  { scheme: 'file', language: 'typescriptreact' },
  { scheme: 'file', language: 'vue' },
  { scheme: 'file', language: 'svelte' },
  { scheme: 'file', language: 'astro' },
  { scheme: 'file', language: 'mdx' },
  // Pattern fallbacks so framework files work without their language extensions.
  { scheme: 'file', pattern: '**/*.vue' },
  { scheme: 'file', pattern: '**/*.svelte' },
  { scheme: 'file', pattern: '**/*.astro' },
  { scheme: 'file', pattern: '**/*.mdx' },
];

const LOG_COMMANDS = [
  'logLens.deleteAtCursor',
  'logLens.commentLogAt',
  'logLens.ignoreLogAt',
  'logLens.copyLogSnippet',
  'logLens.convertLogAt',
  'logLens.openLog',
];

function commandUri(command: string, args: unknown[]): string {
  return `command:${command}?${encodeURIComponent(JSON.stringify(args))}`;
}

/** Accept a Uri, a tree node, or nothing (→ active editor's file). */
function isUri(value: unknown): value is vscode.Uri {
  return !!value && typeof value === 'object' &&
    typeof (value as vscode.Uri).scheme === 'string' &&
    typeof (value as vscode.Uri).fsPath === 'string';
}

function resolveUri(arg: unknown): vscode.Uri | undefined {
  if (isUri(arg)) { return arg; }
  if (arg && typeof arg === 'object') {
    const candidate = arg as { file?: { uri?: unknown }; uri?: unknown };
    if (candidate.file && isUri(candidate.file.uri)) { return candidate.file.uri; }
    if (isUri(candidate.uri)) { return candidate.uri; }
    if (typeof candidate.uri === 'string') { return vscode.Uri.parse(candidate.uri); }
  }
  return vscode.window.activeTextEditor?.document.uri;
}

interface ResolvedLog {
  uri: vscode.Uri;
  call: LogCall;
}

/**
 * Resolve a log call from: command-link args `[uriString, start]`, a tree
 * entry node, or (no args) the call at the active editor's cursor.
 */
async function resolveLogCall(
  service: LogLensService,
  arg?: unknown,
  second?: unknown,
): Promise<ResolvedLog | undefined> {
  if (typeof arg === 'string' && typeof second === 'number') {
    const uri = vscode.Uri.parse(arg);
    const call = await service.getCallAt(uri, second);
    return call ? { uri, call } : undefined;
  }

  if (arg && typeof arg === 'object') {
    const node = arg as { kind?: string; file?: { uri?: vscode.Uri }; call?: LogCall; uri?: unknown; start?: number };
    if (node.kind === 'entry' && node.file?.uri && node.call) {
      const fresh = await service.getCallAt(node.file.uri, node.call.start);
      return { uri: node.file.uri, call: fresh ?? node.call };
    }
    if (isUri(node.uri) && typeof node.start === 'number') {
      const call = await service.getCallAt(node.uri, node.start);
      return call ? { uri: node.uri, call } : undefined;
    }
  }

  const editor = vscode.window.activeTextEditor;
  if (!editor) { return undefined; }
  const offset = editor.document.offsetAt(editor.selection.active);
  const calls = service.parse(editor.document.getText(), editor.document.uri);
  const call = calls.find((c) => offset >= c.start && offset <= c.end)
    ?? calls.find((c) => c.startLine === editor.selection.active.line);
  return call ? { uri: editor.document.uri, call } : undefined;
}

class LogLensCodeLensProvider implements vscode.CodeLensProvider {
  private readonly _onDidChangeCodeLens = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLens = this._onDidChangeCodeLens.event;

  constructor(private readonly service: LogLensService) {}

  refresh(): void {
    this._onDidChangeCodeLens.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!isSupportedUri(document.uri)) { return []; }
    const config = vscode.workspace.getConfiguration('logLens');
    if (!config.get<boolean>('codeLens', true)) { return []; }
    const calls = this.service.parse(document.getText(), document.uri);
    if (calls.length === 0) { return []; }

    const lenses: vscode.CodeLens[] = [];
    const firstLine = new vscode.Range(
      new vscode.Position(calls[0].startLine, 0),
      new vscode.Position(calls[0].startLine, 0),
    );
    lenses.push(
      new vscode.CodeLens(firstLine, {
        title: `LogLens: ${calls.length} console log${calls.length === 1 ? '' : 's'}`,
        command: 'logLens.showLogs',
        arguments: [document.uri],
      }),
      new vscode.CodeLens(firstLine, {
        title: 'Delete all in file',
        command: 'logLens.deleteInFile',
        arguments: [document.uri],
      }),
      new vscode.CodeLens(firstLine, {
        title: 'Comment all',
        command: 'logLens.toggleInFile',
        arguments: [document.uri],
      }),
      new vscode.CodeLens(firstLine, {
        title: 'Convert to logger',
        command: 'logLens.convertInFile',
        arguments: [document.uri],
      }),
    );

    // Optional per-log actions on every log line.
    if (config.get<boolean>('codeLensPerLog', false)) {
      for (const call of calls) {
        const range = new vscode.Range(
          new vscode.Position(call.startLine, 0),
          new vscode.Position(call.startLine, 0),
        );
        const args = [document.uri.toString(), call.start];
        lenses.push(
          new vscode.CodeLens(range, { title: '✕ delete log', command: 'logLens.deleteAtCursor', arguments: args }),
          new vscode.CodeLens(range, { title: 'comment log', command: 'logLens.commentLogAt', arguments: args }),
          new vscode.CodeLens(range, { title: 'ignore log', command: 'logLens.ignoreLogAt', arguments: args }),
          new vscode.CodeLens(range, { title: 'convert to logger', command: 'logLens.convertLogAt', arguments: args }),
        );
      }
    }
    return lenses;
  }
}

class LogLensHoverProvider implements vscode.HoverProvider {
  constructor(private readonly service: LogLensService) {}

  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    if (!isSupportedUri(document.uri)) { return undefined; }
    if (!vscode.workspace.getConfiguration('logLens').get<boolean>('hoverActions', true)) {
      return undefined;
    }
    const offset = document.offsetAt(position);
    const call = this.service.parse(document.getText(), document.uri)
      .find((candidate) => offset >= candidate.start && offset <= candidate.end);
    if (!call) { return undefined; }

    const severity = severityFor(call.method);
    const args = [document.uri.toString(), call.start];
    const sensitive = call.sensitive && call.sensitive.length > 0 ? call.sensitive : undefined;
    const markdown = new vscode.MarkdownString([
      `**console.${call.method}**${call.method === 'debugger' ? '' : ` — ${severity}`}`,
      '',
      `\`${call.snippet}\``,
      ...(sensitive ? ['', `🔐 May log sensitive data: ${sensitive.join(', ')}`] : []),
      '',
      `[$(trash) Delete](${commandUri('logLens.deleteAtCursor', args)}) · ` +
      `[$(comment) Comment](${commandUri('logLens.commentLogAt', args)}) · ` +
      `[$(replace-all) Convert](${commandUri('logLens.convertLogAt', args)}) · ` +
      `[$(eye-closed) Ignore](${commandUri('logLens.ignoreLogAt', args)}) · ` +
      `[$(copy) Copy](${commandUri('logLens.copyLogSnippet', args)})`,
    ].join('\n'));
    markdown.supportThemeIcons = true;
    markdown.isTrusted = { enabledCommands: LOG_COMMANDS };
    const range = new vscode.Range(document.positionAt(call.start), document.positionAt(call.end));
    return new vscode.Hover(markdown, range);
  }
}

type DiagnosticSetting = 'off' | 'hint' | 'information' | 'warning' | 'error';

function diagnosticSeverityFor(setting: DiagnosticSetting, method: string): vscode.DiagnosticSeverity | undefined {
  if (setting === 'off') { return undefined; }
  const base = setting === 'hint'
    ? vscode.DiagnosticSeverity.Hint
    : setting === 'information'
      ? vscode.DiagnosticSeverity.Information
      : setting === 'warning'
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error;
  if (base === vscode.DiagnosticSeverity.Error) { return base; }
  // Error-ish logs are nudged one level more severe than the base setting.
  if (method === 'error' || method === 'assert') {
    return base === vscode.DiagnosticSeverity.Hint
      ? vscode.DiagnosticSeverity.Information
      : base === vscode.DiagnosticSeverity.Information
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error;
  }
  return base;
}

function positionFromOffsets(lineStarts: number[], offset: number): vscode.Position {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (lineStarts[mid] <= offset) { lo = mid; } else { hi = mid - 1; }
  }
  return new vscode.Position(lo, offset - lineStarts[lo]);
}

/** Log entries in files changed according to `git status` (first folder). */
async function gitChangedEntries(service: LogLensService): Promise<LogEntry[] | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showWarningMessage('LogLens: open a workspace folder to use Git-changed filtering.');
    return undefined;
  }
  let stdout: string;
  try {
    stdout = await new Promise<string>((resolve, reject) => {
      execFile('git', ['status', '--porcelain'], { cwd: folder.uri.fsPath }, (error, out) => {
        if (error) { reject(error); } else { resolve(out.toString()); }
      });
    });
  } catch {
    void vscode.window.showWarningMessage('LogLens: could not run `git status` in this folder (not a Git repo?).');
    return undefined;
  }
  const changed = new Set<string>();
  for (const line of stdout.split('\n')) {
    if (line.trim().length < 4) { continue; }
    let rel = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
    if (rel.includes(' -> ')) { rel = rel.split(' -> ').pop() ?? rel; }
    changed.add(path.join(folder.uri.fsPath, rel).toLowerCase());
  }
  return service.getEntries().filter((entry) => changed.has(entry.file.uri.fsPath.toLowerCase()));
}

export function activate(context: vscode.ExtensionContext): void {
  const service = new LogLensService();
  context.subscriptions.push(service);

  const treeProvider = new LogsTreeProvider(service);
  const treeView = vscode.window.createTreeView('logLens.logsView', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  const updateTreeDescription = (): void => {
    const parts: string[] = [];
    if (treeProvider.getGroupBy() !== 'file') { parts.push(`Grouped by ${treeProvider.getGroupBy()}`); }
    if (treeProvider.getFilter()) { parts.push(`Filter: ${treeProvider.getFilter()}`); }
    treeView.description = parts.length > 0 ? parts.join(' · ') : undefined;
  };
  context.subscriptions.push(treeProvider.onDidChangeTreeData(updateTreeDescription));
  updateTreeDescription();

  const codeLensProvider = new LogLensCodeLensProvider(service);
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(LANGUAGE_SELECTOR, codeLensProvider),
    vscode.languages.registerHoverProvider(LANGUAGE_SELECTOR, new LogLensHoverProvider(service)),
    service.onDidChange(() => codeLensProvider.refresh()),
  );

  // --- Problems-panel diagnostics -------------------------------------------
  const diagnostics = vscode.languages.createDiagnosticCollection('loglens');
  context.subscriptions.push(diagnostics);

  const updateDiagnostics = (): void => {
    const setting = vscode.workspace.getConfiguration('logLens')
      .get<DiagnosticSetting>('diagnostics', 'off');
    diagnostics.clear();
    if (setting === 'off') { return; }
    for (const file of service.getFiles()) {
      const fileDiagnostics: vscode.Diagnostic[] = [];
      for (const call of file.calls) {
        const sensitive = call.sensitive && call.sensitive.length > 0 ? call.sensitive : undefined;
        const severity = sensitive
          ? vscode.DiagnosticSeverity.Error
          : diagnosticSeverityFor(setting, call.method);
        if (severity === undefined) { continue; }
        const range = new vscode.Range(
          positionFromOffsets(file.lineStarts, call.start),
          positionFromOffsets(file.lineStarts, call.end),
        );
        const diagnostic = new vscode.Diagnostic(
          range,
          `${file.fileName}:${call.startLine + 1} — console.${call.method} call` +
            (sensitive ? ` (sensitive: ${sensitive.join(', ')})` : ''),
          severity,
        );
        diagnostic.source = 'LogLens';
        diagnostic.code = sensitive ? `sensitive:${sensitive.join(',')}` : call.method;
        fileDiagnostics.push(diagnostic);
      }
      if (fileDiagnostics.length > 0) {
        diagnostics.set(file.uri, fileDiagnostics);
      }
    }
  };
  context.subscriptions.push(service.onDidChange(updateDiagnostics));
  updateDiagnostics();

  // --- Editor decorations -------------------------------------------------
  const errorDec = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(229, 83, 75, 0.18)',
    overviewRulerColor: '#e5534b',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  const warnDec = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(217, 164, 65, 0.18)',
    overviewRulerColor: '#d9a441',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  const otherDec = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(127, 127, 127, 0.14)',
    overviewRulerColor: 'rgba(127,127,127,0.7)',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  const sensitiveDec = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(188, 110, 255, 0.20)',
    overviewRulerColor: '#bc6eff',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  context.subscriptions.push(errorDec, warnDec, otherDec, sensitiveDec);

  const updateDecorations = (editor?: vscode.TextEditor): void => {
    const editors = editor ? [editor] : vscode.window.visibleTextEditors;
    const enabled = vscode.workspace.getConfiguration('logLens').get<boolean>('decorations', true);
    for (const ed of editors) {
      if (!enabled || !isSupportedUri(ed.document.uri)) {
        ed.setDecorations(errorDec, []);
        ed.setDecorations(warnDec, []);
        ed.setDecorations(otherDec, []);
        ed.setDecorations(sensitiveDec, []);
        continue;
      }
      const errors: vscode.DecorationOptions[] = [];
      const warnings: vscode.DecorationOptions[] = [];
      const others: vscode.DecorationOptions[] = [];
      const sensitives: vscode.DecorationOptions[] = [];
      for (const call of service.parse(ed.document.getText(), ed.document.uri)) {
        const range = new vscode.Range(ed.document.positionAt(call.start), ed.document.positionAt(call.end));
        if (call.sensitive && call.sensitive.length > 0) {
          sensitives.push({ range });
          continue;
        }
        const severity = severityFor(call.method);
        const target = severity === 'error' ? errors : severity === 'warn' ? warnings : others;
        target.push({ range });
      }
      ed.setDecorations(errorDec, errors);
      ed.setDecorations(warnDec, warnings);
      ed.setDecorations(otherDec, others);
      ed.setDecorations(sensitiveDec, sensitives);
    }
  };

  // --- Status bar ----------------------------------------------------------
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  statusBar.command = 'logLens.showLogs';
  context.subscriptions.push(statusBar);

  const updateStatusBar = (): void => {
    const counts = service.getCounts();
    if (counts.total === 0) {
      statusBar.text = '$(search) LogLens: 0 🎉';
      statusBar.tooltip = 'LogLens — no console logs found in this workspace';
    } else {
      const extra = [
        counts.sensitive ? `🔐 ${counts.sensitive}` : '',
        counts.errors ? `⛔ ${counts.errors}` : '',
        counts.warnings ? `⚠️ ${counts.warnings}` : '',
      ].filter(Boolean).join(' ');
      statusBar.text = `$(search) LogLens: ${counts.total} in ${counts.files} file${counts.files === 1 ? '' : 's'}${extra ? ` ${extra}` : ''}`;
      statusBar.tooltip = 'Open the LogLens panel — click a log to jump to it';
    }
    statusBar.show();
  };
  context.subscriptions.push(service.onDidChange(updateStatusBar));
  updateStatusBar();

  const refreshDecorationsForUri = (uri: vscode.Uri): void => {
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.fsPath === uri.fsPath) { updateDecorations(editor); }
    }
  };

  const refreshAllDecorations = (): void => {
    for (const editor of vscode.window.visibleTextEditors) { updateDecorations(editor); }
  };

  /** Full rescan with a cancellable progress notification. */
  const scanWithProgress = async (): Promise<void> => {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'LogLens: scanning workspace…',
        cancellable: true,
      },
      async (progress, token) => {
        await service.scanWorkspace({
          onProgress: (scanned, total) => {
            progress.report({
              message: `${scanned}/${total} files`,
              increment: total > 0 ? (25 / total) * 100 : 0,
            });
          },
          isCancelled: () => token.isCancellationRequested,
        });
        if (token.isCancellationRequested) {
          progress.report({ message: 'cancelled — keeping previous results' });
        }
      },
    );
    refreshAllDecorations();
  };

  // --- Selective delete with preview ---------------------------------------
  const previewAndDelete = async (entries: LogEntry[], label: string): Promise<number> => {
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('🎉 No console logs to delete.');
      return 0;
    }
    const fileCount = new Set(entries.map((e) => e.file.uri.fsPath)).size;
    const previewLines = entries.slice(0, 20).map((e) =>
      `${e.file.relativePath}:${e.call.startLine + 1}  ${e.call.snippet}`);
    const more = entries.length > 20 ? `\n… and ${entries.length - 20} more` : '';
    const choice = await vscode.window.showWarningMessage(
      `Delete ${entries.length} console log${entries.length === 1 ? '' : 's'} (${label}) ` +
      `in ${fileCount} file${fileCount === 1 ? '' : 's'}?\n\nPreview:\n${previewLines.join('\n')}${more}\n\n` +
      'Undoable with Ctrl+Z.',
      { modal: true },
      'Delete',
    );
    if (choice !== 'Delete') { return 0; }
    const deleted = await service.deleteEntries(entries);
    if (deleted > 0) {
      void vscode.window.showInformationMessage(
        `🗑️ Deleted ${deleted} console log${deleted === 1 ? '' : 's'}.`);
    } else {
      void vscode.window.showWarningMessage('LogLens: nothing was deleted (files may have changed).');
    }
    refreshAllDecorations();
    return deleted;
  };

  // --- Logger conversion helpers -------------------------------------------
  const getLoggerOptions = async (): Promise<LoggerOptions | undefined> => {
    const base = service.loggerOptions();
    if (!isValidLoggerExpression(base.name)) {
      const name = await vscode.window.showInputBox({
        prompt: 'Logger expression (e.g. logger or loggers.app)',
        value: 'logger',
        ignoreFocusOut: true,
        validateInput: (value) => isValidLoggerExpression(value) ? undefined : 'Enter a valid identifier path, e.g. logger',
      });
      if (name === undefined) { return undefined; }
      base.name = name.trim();
    }
    if (base.importStatement?.trim() || base.importPath?.trim()) {
      return base;
    }
    const importPath = await vscode.window.showInputBox({
      prompt: `Import path for ${base.name} (used when a file does not import it yet; blank to skip)`,
      value: './logger',
      placeHolder: './logger',
      ignoreFocusOut: true,
    });
    if (importPath === undefined) { return undefined; }
    return { ...base, importPath: importPath.trim() };
  };

  const previewAndConvert = async (entries: LogEntry[], label: string): Promise<number> => {
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('No console logs to convert.');
      return 0;
    }
    const options = await getLoggerOptions();
    if (!options) { return 0; }
    const fileCount = new Set(entries.map((e) => e.file.uri.fsPath)).size;
    const previewLines = entries.slice(0, 20).map((e) =>
      `${e.file.relativePath}:${e.call.startLine + 1}  ${e.call.snippet}`);
    const more = entries.length > 20 ? `\n… and ${entries.length - 20} more` : '';
    const choice = await vscode.window.showWarningMessage(
      `Convert ${entries.length} console log${entries.length === 1 ? '' : 's'} (${label}) ` +
      `to ${options.name}.* in ${fileCount} file${fileCount === 1 ? '' : 's'}?\n\nPreview:\n${previewLines.join('\n')}${more}\n\n` +
      'Undoable with Ctrl+Z.',
      { modal: true },
      'Convert',
    );
    if (choice !== 'Convert') { return 0; }
    const converted = await service.convertEntries(entries, options);
    void vscode.window.showInformationMessage(
      converted > 0
        ? `🪵 Converted ${converted} log${converted === 1 ? '' : 's'} to ${options.name}.*.`
        : 'LogLens: nothing was converted (files may have changed).',
    );
    refreshAllDecorations();
    return converted;
  };

  // --- Workspace file writing (tooling) ------------------------------------
  const ensureParentDir = async (uri: vscode.Uri): Promise<void> => {
    const root = path.parse(uri.fsPath).root;
    const dir = path.dirname(uri.fsPath);
    let current = root;
    for (const part of dir.slice(root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(current));
      } catch { /* already exists */ }
    }
  };

  const writeTextFile = async (uri: vscode.Uri, content: string): Promise<void> => {
    await ensureParentDir(uri);
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
  };

  const writeHookFile = async (relativePath: string, content: string, appendContent: string): Promise<void> => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showWarningMessage('LogLens: open a workspace folder first.');
      return;
    }
    const uri = vscode.Uri.joinPath(folder.uri, ...relativePath.split('/'));
    let exists = false;
    try {
      await vscode.workspace.fs.stat(uri);
      exists = true;
    } catch { /* does not exist yet */ }

    if (exists) {
      const choice = await vscode.window.showWarningMessage(
        `${relativePath} already exists. Append the LogLens check, replace it, or cancel?`,
        { modal: true },
        'Append',
        'Replace',
      );
      if (!choice) { return; }
      if (choice === 'Append') {
        const existing = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        const separator = existing.endsWith('\n') ? '\n' : '\n\n';
        await writeTextFile(uri, `${existing}${separator}${appendContent}`);
      } else {
        await writeTextFile(uri, content);
      }
    } else {
      await writeTextFile(uri, content);
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc);
    void vscode.window.showInformationMessage(`LogLens: wrote ${relativePath}.`);
  };

  // --- Commands ------------------------------------------------------------
  context.subscriptions.push(
    vscode.commands.registerCommand('logLens.showLogs', async () => {
      try {
        await vscode.commands.executeCommand('workbench.view.extension.logLens');
      } catch { /* container may already be visible */ }
      await vscode.commands.executeCommand('logLens.logsView.focus');
    }),

    vscode.commands.registerCommand('logLens.refresh', async () => {
      await scanWithProgress();
      const counts = service.getCounts();
      const limitNote = service.scanTruncated ? ' (file limit reached — raise logLens.maxFiles)' : '';
      void vscode.window.showInformationMessage(
        counts.total === 0
          ? `🔍 LogLens: no console logs found 🎉${limitNote}`
          : `🔍 LogLens: found ${counts.total} log${counts.total === 1 ? '' : 's'} in ${counts.files} file${counts.files === 1 ? '' : 's'}.${limitNote}`,
      );
    }),

    vscode.commands.registerCommand('logLens.openLog', async (uriString?: string, line?: number) => {
      if (!uriString) { return; }
      const uri = vscode.Uri.parse(uriString);
      const editor = await vscode.window.showTextDocument(uri, { preview: false });
      const targetLine = Math.min(line ?? 0, Math.max(0, editor.document.lineCount - 1));
      const position = new vscode.Position(targetLine, 0);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    }),

    vscode.commands.registerCommand('logLens.deleteAll', async () => {
      await previewAndDelete(service.getEntries(), 'workspace-wide');
    }),

    vscode.commands.registerCommand('logLens.deleteGroup', async (arg?: unknown) => {
      const node = arg as LogNode | undefined;
      if (node?.kind === 'group') {
        await previewAndDelete(node.entries, node.label);
      }
    }),

    vscode.commands.registerCommand('logLens.selectiveDelete', async () => {
      const all = service.getEntries();
      if (all.length === 0) {
        void vscode.window.showInformationMessage('🎉 No console logs to delete.');
        return;
      }
      const mode = await vscode.window.showQuickPick([
        { id: 'all', label: 'All logs in workspace', description: `${all.length} logs` },
        { id: 'methods', label: 'By method…', description: 'e.g. only console.log' },
        { id: 'files', label: 'By file…', description: 'pick files to clean' },
        { id: 'folders', label: 'By folder…', description: 'clean one directory' },
        { id: 'git', label: 'Changed files only (Git)', description: 'uncommitted changes' },
      ], { placeHolder: 'Delete logs… choose a scope' });
      if (!mode) { return; }

      let targets: LogEntry[] = [];
      if (mode.id === 'all') {
        targets = all;
      } else if (mode.id === 'methods') {
        const counts = new Map<string, number>();
        for (const e of all) { counts.set(e.call.method, (counts.get(e.call.method) ?? 0) + 1); }
        const picks = await vscode.window.showQuickPick(
          [...counts.entries()].map(([method, n]) => ({
            method,
            label: method === 'debugger' ? 'debugger;' : `console.${method}`,
            description: `${n} log${n === 1 ? '' : 's'}`,
          })),
          { placeHolder: 'Pick methods to delete (multi-select)', canPickMany: true },
        );
        if (!picks?.length) { return; }
        const chosen = new Set(picks.map((p) => p.method));
        targets = all.filter((e) => chosen.has(e.call.method));
      } else if (mode.id === 'files') {
        const picks = await vscode.window.showQuickPick(
          service.getFiles().map((file) => ({
            uriString: file.uri.toString(),
            label: file.fileName,
            description: file.relativePath,
            detail: `${file.calls.length} log${file.calls.length === 1 ? '' : 's'}`,
          })),
          { placeHolder: 'Pick files to clean (multi-select)', canPickMany: true },
        );
        if (!picks?.length) { return; }
        const chosen = new Set(picks.map((p) => p.uriString));
        targets = all.filter((e) => chosen.has(e.file.uri.toString()));
      } else if (mode.id === 'folders') {
        const dirOf = (rel: string): string => {
          const parts = rel.replaceAll('\\', '/').split('/');
          return parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
        };
        const dirs = [...new Set(all.map((e) => dirOf(e.file.relativePath)))].sort();
        const picks = await vscode.window.showQuickPick(
          dirs.map((dir) => {
            const n = all.filter((e) => dirOf(e.file.relativePath) === dir).length;
            return { dir, label: dir, description: `${n} log${n === 1 ? '' : 's'}` };
          }),
          { placeHolder: 'Pick folders to clean (multi-select)', canPickMany: true },
        );
        if (!picks?.length) { return; }
        const chosen = new Set(picks.map((p) => p.dir));
        targets = all.filter((e) => chosen.has(dirOf(e.file.relativePath)));
      } else if (mode.id === 'git') {
        const changed = await gitChangedEntries(service);
        if (!changed) { return; }
        if (changed.length === 0) {
          void vscode.window.showInformationMessage('LogLens: no logs in Git-changed files. 🎉');
          return;
        }
        targets = changed;
      }

      await previewAndDelete(targets, mode.label);
    }),

    vscode.commands.registerCommand('logLens.deleteInSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        void vscode.window.showInformationMessage('LogLens: select some text containing logs first.');
        return;
      }
      const start = editor.document.offsetAt(editor.selection.start);
      const end = editor.document.offsetAt(editor.selection.end);
      const inSelection = service.parse(editor.document.getText(), editor.document.uri)
        .filter((call) => call.start < end && call.end > start);
      if (inSelection.length === 0) {
        void vscode.window.showInformationMessage('No console logs in the selection.');
        return;
      }
      const ok = await service.deleteCalls(editor.document.uri, inSelection);
      void vscode.window.showInformationMessage(
        ok ? `🗑️ Deleted ${inSelection.length} log${inSelection.length === 1 ? '' : 's'} in selection.` : 'Could not delete those logs.',
      );
      updateDecorations(editor);
    }),

    vscode.commands.registerCommand('logLens.deleteInFile', async (arg?: unknown) => {
      const uri = resolveUri(arg);
      if (!uri) {
        void vscode.window.showWarningMessage('LogLens: open a JS/TS file first.');
        return;
      }
      const before = service.getFile(uri)?.calls.length ?? 0;
      const deleted = await service.deleteInFile(uri);
      void vscode.window.showInformationMessage(
        deleted > 0
          ? `🗑️ Deleted ${deleted} log${deleted === 1 ? '' : 's'} from ${uri.fsPath.split(/[\\/]/).pop()}.`
          : before === 0 ? 'No console logs in this file.' : 'Could not delete logs in this file.',
      );
      refreshDecorationsForUri(uri);
    }),

    vscode.commands.registerCommand('logLens.deleteAtCursor', async (arg?: unknown, second?: unknown) => {
      const resolved = await resolveLogCall(service, arg, second);
      if (!resolved) {
        void vscode.window.showInformationMessage('No console log at the cursor.');
        return;
      }
      const ok = await service.deleteCalls(resolved.uri, [resolved.call]);
      void vscode.window.showInformationMessage(ok ? '🗑️ Log deleted.' : 'Could not delete that log.');
      refreshDecorationsForUri(resolved.uri);
    }),

    vscode.commands.registerCommand('logLens.commentLogAt', async (arg?: unknown, second?: unknown) => {
      const resolved = await resolveLogCall(service, arg, second);
      if (!resolved) {
        void vscode.window.showInformationMessage('No console log at the cursor.');
        return;
      }
      const ok = await service.commentCalls(resolved.uri, [resolved.call]);
      void vscode.window.showInformationMessage(ok ? '💬 Log commented out.' : 'Could not comment that log.');
      refreshDecorationsForUri(resolved.uri);
    }),

    vscode.commands.registerCommand('logLens.ignoreLogAt', async (arg?: unknown, second?: unknown) => {
      const resolved = await resolveLogCall(service, arg, second);
      if (!resolved) {
        void vscode.window.showInformationMessage('No console log at the cursor.');
        return;
      }
      const ok = await service.ignoreCallAt(resolved.uri, resolved.call.start);
      void vscode.window.showInformationMessage(
        ok ? '🙈 Log ignored with `// loglens-ignore`.' : 'Could not add an ignore directive.',
      );
      refreshDecorationsForUri(resolved.uri);
    }),

    vscode.commands.registerCommand('logLens.copyLogSnippet', async (arg?: unknown, second?: unknown) => {
      const resolved = await resolveLogCall(service, arg, second);
      if (!resolved) {
        void vscode.window.showInformationMessage('No console log at the cursor.');
        return;
      }
      const text = await service.getText(resolved.uri);
      const snippet = text !== undefined
        ? text.slice(resolved.call.start, resolved.call.end)
        : resolved.call.snippet;
      await vscode.env.clipboard.writeText(snippet);
      void vscode.window.showInformationMessage('📋 Log snippet copied.');
    }),

    vscode.commands.registerCommand('logLens.convertLogAt', async (arg?: unknown, second?: unknown) => {
      const resolved = await resolveLogCall(service, arg, second);
      if (!resolved) {
        void vscode.window.showInformationMessage('No console log at the cursor.');
        return;
      }
      const options = await getLoggerOptions();
      if (!options) { return; }
      const converted = await service.convertCalls(resolved.uri, [resolved.call], options);
      void vscode.window.showInformationMessage(
        converted > 0
          ? `🪵 Converted to ${options.name}.${loggerLevelFor(resolved.call.method, options.levelMap ?? {}) ?? resolved.call.method}().`
          : 'Could not convert that log (debugger statements are skipped).',
      );
      refreshDecorationsForUri(resolved.uri);
    }),

    vscode.commands.registerCommand('logLens.convertInFile', async (arg?: unknown) => {
      const uri = resolveUri(arg);
      if (!uri) {
        void vscode.window.showWarningMessage('LogLens: open a JS/TS file first.');
        return;
      }
      const options = await getLoggerOptions();
      if (!options) { return; }
      const converted = await service.convertInFile(uri, options);
      void vscode.window.showInformationMessage(
        converted > 0
          ? `🪵 Converted ${converted} log${converted === 1 ? '' : 's'} in ${uri.fsPath.split(/[\\/]/).pop()} to ${options.name}.*.`
          : 'No convertible console logs in this file.',
      );
      refreshDecorationsForUri(uri);
    }),

    vscode.commands.registerCommand('logLens.convertAllLogs', async () => {
      await previewAndConvert(service.getEntries(), 'workspace-wide');
    }),

    vscode.commands.registerCommand('logLens.exportReport', async () => {
      const format = await vscode.window.showQuickPick([
        { id: 'json', label: 'JSON', description: 'loglens-report.json' },
        { id: 'markdown', label: 'Markdown', description: 'loglens-report.md' },
        { id: 'csv', label: 'CSV', description: 'loglens-report.csv' },
      ], { placeHolder: 'Export LogLens report as…' });
      if (!format) { return; }

      const entries = service.getEntries().map((entry) => ({
        file: entry.file.relativePath,
        line: entry.call.startLine + 1,
        method: entry.call.method,
        snippet: entry.call.snippet,
        sensitive: entry.call.sensitive,
      }));
      const generatedAt = new Date().toISOString();
      const ext = format.id === 'markdown' ? 'md' : format.id;
      const content = format.id === 'json'
        ? buildReportJson(entries, generatedAt)
        : format.id === 'markdown'
          ? buildReportMarkdown(entries, generatedAt)
          : buildReportCsv(entries);

      const folder = vscode.workspace.workspaceFolders?.[0];
      const target = await vscode.window.showSaveDialog({
        defaultUri: folder
          ? vscode.Uri.joinPath(folder.uri, `loglens-report.${ext}`)
          : undefined,
        filters: { Reports: [ext] },
      });
      if (!target) { return; }
      await writeTextFile(target, content);
      const doc = await vscode.workspace.openTextDocument(target);
      await vscode.window.showTextDocument(doc);
      void vscode.window.showInformationMessage(
        `LogLens: exported ${entries.length} log${entries.length === 1 ? '' : 's'} to ${target.fsPath.split(/[\\/]/).pop()}.`);
    }),

    vscode.commands.registerCommand('logLens.generateEslintConfig', async () => {
      const kind = await vscode.window.showQuickPick([
        { id: 'flat', label: 'Flat config (eslint.config.js)', description: 'ESLint v9+' },
        { id: 'legacy', label: 'Legacy (.eslintrc JSON)', description: 'ESLint v8 and earlier' },
      ], { placeHolder: 'Generate an ESLint no-console snippet…' });
      if (!kind) { return; }
      const methods = service.methods();
      const content = kind.id === 'flat' ? buildEslintFlatConfig(methods) : buildEslintLegacyConfig(methods);
      const doc = await vscode.workspace.openTextDocument({
        language: kind.id === 'flat' ? 'javascript' : 'json',
        content,
      });
      await vscode.window.showTextDocument(doc);
      void vscode.window.showInformationMessage('LogLens: ESLint snippet ready — merge it into your config.');
    }),

    vscode.commands.registerCommand('logLens.generatePreCommitHook', async () => {
      const kind = await vscode.window.showQuickPick([
        { id: 'husky', label: 'Husky (.husky/pre-commit)', description: 'Recommended; committed with your repo' },
        { id: 'git', label: 'Git hook (.git/hooks/pre-commit)', description: 'Local to this clone only' },
      ], { placeHolder: 'Generate a pre-commit hook that blocks new console logs…' });
      if (!kind) { return; }
      const methods = service.methods();
      const relativePath = kind.id === 'husky' ? '.husky/pre-commit' : '.git/hooks/pre-commit';
      await writeHookFile(relativePath, buildPreCommitHook(methods), buildGitHookAppend(methods));
    }),

    vscode.commands.registerCommand('logLens.toggleInFile', async (arg?: unknown) => {
      const uri = resolveUri(arg);
      if (!uri) {
        void vscode.window.showWarningMessage('LogLens: open a JS/TS file first.');
        return;
      }
      const result = await service.toggleInFile(uri);
      void vscode.window.showInformationMessage(`LogLens: ${result}`);
      refreshDecorationsForUri(uri);
    }),

    vscode.commands.registerCommand('logLens.filterLogs', async () => {
      const input = await vscode.window.showInputBox({
        prompt: 'Filter logs by file name, method, snippet text, or line number',
        placeHolder: 'e.g. api, console.warn, Line 42…',
        value: treeProvider.getFilter(),
        ignoreFocusOut: true,
      });
      if (input === undefined) { return; }
      treeProvider.setFilter(input);
    }),

    vscode.commands.registerCommand('logLens.clearFilter', () => {
      treeProvider.clearFilter();
    }),

    vscode.commands.registerCommand('logLens.setGroupBy', async () => {
      const current = treeProvider.getGroupBy();
      const modes: Array<{ id: TreeGroupBy; label: string; description: string }> = [
        { id: 'file', label: 'By file', description: 'Classic tree: files → logs' },
        { id: 'method', label: 'By method', description: 'console.log, console.warn, …' },
        { id: 'severity', label: 'By severity', description: 'Error / Warning / Other' },
        { id: 'sensitive', label: 'By sensitivity', description: '🔐 Sensitive data first, then other logs' },
      ];
      const picked = await vscode.window.showQuickPick(modes, {
        placeHolder: 'Group logs by…',
      });
      if (!picked || picked.id === current) { return; }
      treeProvider.setGroupBy(picked.id);
    }),

    vscode.commands.registerCommand('logLens.toggleDiagnostics', async () => {
      const options: Array<{ id: DiagnosticSetting; label: string; description: string }> = [
        { id: 'off', label: 'Off', description: 'No Problems-panel diagnostics' },
        { id: 'hint', label: 'Hint', description: 'Subtle markers (errors surface as information)' },
        { id: 'information', label: 'Information', description: 'Errors surface as warnings' },
        { id: 'warning', label: 'Warning', description: 'Errors surface as errors' },
        { id: 'error', label: 'Error', description: 'Everything is an error' },
      ];
      const picked = await vscode.window.showQuickPick(options, {
        placeHolder: 'LogLens diagnostics severity in the Problems panel',
      });
      if (!picked) { return; }
      const target = (vscode.workspace.workspaceFolders?.length ?? 0) > 0
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
      await vscode.workspace.getConfiguration('logLens').update('diagnostics', picked.id, target);
      updateDiagnostics();
    }),
  );

  // --- Document events -----------------------------------------------------
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const scheduleUpdate = (document: vscode.TextDocument): void => {
    const key = document.uri.fsPath;
    const existing = timers.get(key);
    if (existing) { clearTimeout(existing); }
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      service.updateDocument(document);
      refreshDecorationsForUri(document.uri);
    }, 300));
  };

  // --- External file changes (git, codegen, other tools) -------------------
  const externalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const scheduleExternal = (uri: vscode.Uri): void => {
    const key = uri.fsPath;
    const existing = externalTimers.get(key);
    if (existing) { clearTimeout(existing); }
    externalTimers.set(key, setTimeout(() => {
      externalTimers.delete(key);
      const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === key);
      if (open) {
        service.updateDocument(open);
        refreshDecorationsForUri(uri);
      } else {
        void service.refreshFile(uri).then(() => refreshDecorationsForUri(uri));
      }
    }, 250));
  };

  let fileWatcher: vscode.FileSystemWatcher | undefined;
  const setupWatcher = (): void => {
    fileWatcher?.dispose();
    fileWatcher = undefined;
    if (!vscode.workspace.getConfiguration('logLens').get<boolean>('watchExternal', true)) {
      return;
    }
    fileWatcher = vscode.workspace.createFileSystemWatcher(SCAN_GLOB);
    fileWatcher.onDidChange((uri) => scheduleExternal(uri));
    fileWatcher.onDidCreate((uri) => scheduleExternal(uri));
    fileWatcher.onDidDelete((uri) => {
      service.removeUri(uri.fsPath);
      refreshDecorationsForUri(uri);
    });
    context.subscriptions.push(fileWatcher);
  };
  setupWatcher();

  context.subscriptions.push(
    {
      dispose: () => {
        for (const t of timers.values()) { clearTimeout(t); }
        for (const t of externalTimers.values()) { clearTimeout(t); }
      },
    },

    vscode.workspace.onDidOpenTextDocument((document) => {
      service.updateDocument(document);
    }),

    vscode.workspace.onDidChangeTextDocument((event) => {
      scheduleUpdate(event.document);
    }),

    vscode.workspace.onDidSaveTextDocument((document) => {
      service.updateDocument(document);
      refreshDecorationsForUri(document.uri);
    }),

    vscode.workspace.onDidCloseTextDocument((document) => {
      // Re-read from disk so unsaved-then-discarded edits don't haunt the cache.
      void service.refreshFile(document.uri).then(() => refreshDecorationsForUri(document.uri));
    }),

    vscode.window.onDidChangeVisibleTextEditors(() => updateDecorations()),

    vscode.workspace.onDidChangeConfiguration(async (event) => {
      const affectsLogLens = event.affectsConfiguration('logLens');
      if (!affectsLogLens &&
        !event.affectsConfiguration('search') &&
        !event.affectsConfiguration('files')) {
        return;
      }
      if (event.affectsConfiguration('logLens.treeGroupBy')) {
        treeProvider.syncGroupByFromConfig();
      }
      if (event.affectsConfiguration('logLens.watchExternal')) {
        setupWatcher();
      }
      await service.scanWorkspace();
      updateDecorations();
      codeLensProvider.refresh();
      updateDiagnostics();
    }),

    // Files created/deleted/renamed on disk (e.g. by git or another tool).
    vscode.workspace.onDidCreateFiles((event) => {
      for (const uri of event.files) { void service.refreshFile(uri); }
    }),
    vscode.workspace.onDidDeleteFiles((event) => {
      for (const uri of event.files) { service.removeUri(uri.fsPath); }
    }),
    vscode.workspace.onDidRenameFiles((event) => {
      for (const file of event.files) {
        service.removeUri(file.oldUri.fsPath);
        void service.refreshFile(file.newUri);
      }
    }),
  );

  // Initial scan + paint any already-visible editors.
  void service.scanWorkspace().then(() => updateStatusBar());
  updateDecorations();
}

export function deactivate(): void {
  // Nothing to persist: the cache is rebuilt from disk on activation.
}

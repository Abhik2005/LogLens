import * as vscode from 'vscode';
import { FileLogs, LogEntry, LogLensService } from './service';
import { LogCall, severityFor } from './scanner';

export type TreeGroupBy = 'file' | 'method' | 'severity' | 'sensitive';

export type LogNode =
  | { kind: 'file'; file: FileLogs }
  | { kind: 'entry'; file: FileLogs; call: LogCall }
  | { kind: 'group'; groupBy: Exclude<TreeGroupBy, 'file'>; key: string; label: string; entries: LogEntry[] }
  | { kind: 'message'; text: string };

function configGroupBy(): TreeGroupBy {
  const value = vscode.workspace.getConfiguration('logLens').get<string>('treeGroupBy', 'file');
  return value === 'method' || value === 'severity' || value === 'sensitive' ? value : 'file';
}

const SEVERITY_ORDER = [
  { key: 'error', label: 'Error' },
  { key: 'warn', label: 'Warning' },
  { key: 'other', label: 'Other' },
] as const;

export class LogsTreeProvider implements vscode.TreeDataProvider<LogNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<LogNode | undefined | null | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private filterText = '';
  private groupBy: TreeGroupBy = configGroupBy();

  constructor(private readonly service: LogLensService) {
    service.onDidChange(() => this._onDidChangeTreeData.fire());
  }

  getFilter(): string {
    return this.filterText;
  }

  getGroupBy(): TreeGroupBy {
    return this.groupBy;
  }

  setFilter(text: string): void {
    this.filterText = text.trim();
    void vscode.commands.executeCommand('setContext', 'logLens.filterActive', this.filterText.length > 0);
    this._onDidChangeTreeData.fire();
  }

  clearFilter(): void {
    this.setFilter('');
  }

  setGroupBy(mode: TreeGroupBy): void {
    this.groupBy = mode;
    this._onDidChangeTreeData.fire();
  }

  /** Re-read `logLens.treeGroupBy` (called when settings change). */
  syncGroupByFromConfig(): void {
    this.groupBy = configGroupBy();
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  private matchesFilter(file: FileLogs, call: LogCall): boolean {
    if (!this.filterText) { return true; }
    const query = this.filterText.toLowerCase();
    const haystack = [
      call.snippet,
      call.method,
      `console.${call.method}`,
      severityFor(call.method),
      file.fileName,
      file.relativePath,
      String(call.startLine + 1),
      `line ${call.startLine + 1}`,
      ...(call.sensitive ?? []),
      call.sensitive && call.sensitive.length > 0 ? 'sensitive' : '',
    ].join('\n').toLowerCase();
    return haystack.includes(query);
  }

  /** Files with only the calls that pass the current filter. */
  private filteredFiles(): FileLogs[] {
    return this.service.getFiles()
      .map((file) => ({ ...file, calls: file.calls.filter((call) => this.matchesFilter(file, call)) }))
      .filter((file) => file.calls.length > 0);
  }

  private entryNode(entry: LogEntry): LogNode {
    return { kind: 'entry', file: entry.file, call: entry.call };
  }

  getTreeItem(node: LogNode): vscode.TreeItem {
    if (node.kind === 'message') {
      const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon(this.filterText ? 'filter' : 'check');
      return item;
    }

    if (node.kind === 'group') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `group:${node.groupBy}:${node.key}`;
      item.contextValue = 'logLensGroup';
      const count = node.entries.length;
      item.description = `${count} log${count === 1 ? '' : 's'}`;
      item.iconPath = new vscode.ThemeIcon(
        node.groupBy === 'sensitive'
          ? node.key === 'sensitive' ? 'lock' : 'list-unordered'
          : node.groupBy === 'severity'
            ? node.key === 'error' ? 'error' : node.key === 'warn' ? 'warning' : 'info'
            : 'list-unordered',
      );
      const byFile = new Map<string, number>();
      for (const entry of node.entries) {
        byFile.set(entry.file.relativePath, (byFile.get(entry.file.relativePath) ?? 0) + 1);
      }
      const topFiles = [...byFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      item.tooltip = new vscode.MarkdownString([
        `**${node.label}** — ${count} log${count === 1 ? '' : 's'}`,
        '',
        'Top files:',
        '',
        ...topFiles.map(([path, n]) => `- \`${path}\` (${n})`),
      ].join('\n'));
      return item;
    }

    if (node.kind === 'file') {
      const { file } = node;
      const count = file.calls.length;
      const item = new vscode.TreeItem(file.fileName, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `file:${file.uri.fsPath}`;
      item.contextValue = 'logLensFile';
      item.resourceUri = file.uri;
      const errors = file.calls.filter((c) => severityFor(c.method) === 'error').length;
      const warnings = file.calls.filter((c) => severityFor(c.method) === 'warn').length;
      const sensitive = file.calls.filter((c) => c.sensitive && c.sensitive.length > 0).length;
      item.description = `${count} log${count === 1 ? '' : 's'}` +
        (sensitive ? ` · ${sensitive}🔐` : '') +
        (errors ? ` · ${errors}⛔` : '') + (warnings ? ` · ${warnings}⚠️` : '');
      item.tooltip = new vscode.MarkdownString(
        `**${file.relativePath}**\n\n${count} console call${count === 1 ? '' : 's'} found.` +
        (sensitive ? `\n\n🔐 ${sensitive} may log sensitive data.` : ''),
      );
      return item;
    }

    const { file, call } = node;
    const severity = severityFor(call.method);
    const label = call.method === 'debugger' ? 'debugger;' : `console.${call.method}(…)`;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.id = `entry:${file.uri.fsPath}:${call.start}`;
    item.contextValue = 'logLensEntry';
    const sensitiveLabels = call.sensitive && call.sensitive.length > 0 ? call.sensitive : undefined;
    item.description = `${file.fileName}:${call.startLine + 1}` +
      (sensitiveLabels ? ` · 🔐 ${sensitiveLabels.join(', ')}` : '');
    item.iconPath = new vscode.ThemeIcon(
      sensitiveLabels
        ? 'lock'
        : severity === 'error' ? 'error' : severity === 'warn' ? 'warning' : 'info',
    );
    item.tooltip = new vscode.MarkdownString([
      `\`${call.snippet}\``,
      '',
      `**${file.relativePath}:${call.startLine + 1}** · console.${call.method}`,
      ...(sensitiveLabels ? ['', `🔐 May log sensitive data: ${sensitiveLabels.join(', ')}`] : []),
    ].join('\n'));
    item.command = {
      command: 'logLens.openLog',
      title: 'Open Log',
      arguments: [file.uri.toString(), call.startLine],
    };
    return item;
  }

  getChildren(element?: LogNode): LogNode[] {
    if (!element) {
      const files = this.filteredFiles();
      const total = files.reduce((sum, file) => sum + file.calls.length, 0);
      if (total === 0) {
        return [{
          kind: 'message',
          text: this.filterText
            ? `No logs match "${this.filterText}"`
            : 'No console logs found 🎉',
        }];
      }

      if (this.groupBy === 'file') {
        return files.map((file) => ({ kind: 'file' as const, file }));
      }

      const entries: LogEntry[] = [];
      for (const file of files) {
        for (const call of file.calls) {
          entries.push({ file, call });
        }
      }

      if (this.groupBy === 'method') {
        const byMethod = new Map<string, LogEntry[]>();
        for (const entry of entries) {
          const list = byMethod.get(entry.call.method) ?? [];
          list.push(entry);
          byMethod.set(entry.call.method, list);
        }
        return [...byMethod.entries()]
          .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
          .map(([method, methodEntries]) => ({
            kind: 'group' as const,
            groupBy: 'method' as const,
            key: method,
            label: method === 'debugger' ? 'debugger;' : `console.${method}`,
            entries: methodEntries,
          }));
      }

      if (this.groupBy === 'sensitive') {
        return [
          {
            kind: 'group' as const,
            groupBy: 'sensitive' as const,
            key: 'sensitive',
            label: 'Sensitive',
            entries: entries.filter((e) => e.call.sensitive && e.call.sensitive.length > 0),
          },
          {
            kind: 'group' as const,
            groupBy: 'sensitive' as const,
            key: 'other',
            label: 'Other logs',
            entries: entries.filter((e) => !e.call.sensitive || e.call.sensitive.length === 0),
          },
        ].filter((group) => group.entries.length > 0);
      }

      // severity
      return SEVERITY_ORDER
        .map(({ key, label }) => ({
          kind: 'group' as const,
          groupBy: 'severity' as const,
          key,
          label,
          entries: entries.filter((entry) => severityFor(entry.call.method) === key),
        }))
        .filter((group) => group.entries.length > 0);
    }

    if (element.kind === 'file') {
      return element.file.calls.map((call) => ({ kind: 'entry' as const, file: element.file, call }));
    }
    if (element.kind === 'group') {
      return element.entries.map((entry) => this.entryNode(entry));
    }
    return [];
  }
}

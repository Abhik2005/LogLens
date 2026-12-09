/**
 * Pure helpers for converting `console.*` calls to a logger.
 * Kept free of the `vscode` import so it can be unit tested in plain Node.
 */
import { extractScriptRanges, ScriptRange } from './scanner';

export interface LoggerOptions {
  /** Logger expression, e.g. `logger` or `loggers.app`. */
  name: string;
  /** Module specifier used to build an import when none is configured. */
  importPath?: string;
  /** Full import/require statement to insert verbatim when needed. */
  importStatement?: string;
  /** Per-method level overrides, e.g. `{ log: 'info' }`. */
  levelMap?: Record<string, string>;
}

export interface ConvertibleCall {
  start: number;
  end: number;
  method: string;
  /** When false, the call is skipped (nested/value uses are unsafe to rewrite). */
  isStatement?: boolean;
}

export const DEFAULT_LOGGER_LEVELS: Record<string, string> = {
  log: 'debug',
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
  trace: 'trace',
  dir: 'debug',
  table: 'debug',
  group: 'debug',
  groupCollapsed: 'debug',
  groupEnd: 'debug',
  time: 'debug',
  timeEnd: 'debug',
  count: 'debug',
  assert: 'error',
};

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const LOGGER_EXPRESSION = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;

export function isValidLoggerExpression(name: string): boolean {
  return LOGGER_EXPRESSION.test(name.trim());
}

export function loggerLevelFor(
  method: string,
  levelMap: Record<string, string> = {},
): string | undefined {
  if (method === 'debugger') { return undefined; }
  const custom = levelMap[method]?.trim();
  const level = custom || DEFAULT_LOGGER_LEVELS[method];
  return level && IDENTIFIER.test(level) ? level : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The import statement LogLens inserts when a file doesn't use the logger yet. */
export function buildLoggerImportStatement(options: LoggerOptions): string {
  const custom = options.importStatement?.trim();
  if (custom) {
    return custom.endsWith(';') ? custom : `${custom};`;
  }
  const path = (options.importPath?.trim() || './logger').replaceAll('\\', '/');
  const root = options.name.trim().split('.')[0] || 'logger';
  const escapedPath = path.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  return `import { ${root} } from '${escapedPath}';`;
}

function relevantRange(
  text: string,
  fileName: string,
  callStart?: number,
): ScriptRange | undefined {
  const ranges = extractScriptRanges(text, fileName);
  if (ranges.length === 0) { return undefined; }
  if (callStart !== undefined) {
    const containing = ranges.find((r) => callStart >= r.start && callStart < r.end);
    if (containing) { return containing; }
  }
  return ranges[0];
}

/** Does this text already import or declare the logger binding? */
export function fileUsesLogger(
  text: string,
  fileName: string,
  loggerName: string,
  callStart?: number,
): boolean {
  const range = relevantRange(text, fileName, callStart);
  const haystack = range ? text.slice(range.start, range.end) : text;
  const root = escapeRegExp(loggerName.trim().split('.')[0] || 'logger');
  if (new RegExp(`\\bimport\\b[^;'"]*\\b${root}\\b[^;'"]*\\bfrom\\b`).test(haystack)) {
    return true;
  }
  if (new RegExp(`\\b(?:const|let|var|function|class)\\s+(?:\\{[^}]*\\b${root}\\b[^}]*\\}|${root}\\b)`).test(haystack)) {
    return true;
  }
  return false;
}

/**
 * Offset at which to insert the logger import, or undefined when the file
 * already uses the logger. For framework files the import goes into the
 * script block containing the call (MDX imports go at the top of the file).
 */
export function findLoggerImportInsertion(
  text: string,
  fileName: string,
  options: LoggerOptions,
  callStart?: number,
): number | undefined {
  if (!isValidLoggerExpression(options.name)) { return undefined; }
  const extension = fileName.toLowerCase().split('.').pop() ?? '';

  if (extension === 'mdx') {
    // MDX imports live outside code fences, at the top of the document.
    return fileUsesLogger(text, fileName, options.name) ? undefined : 0;
  }

  if (fileUsesLogger(text, fileName, options.name, callStart)) {
    return undefined;
  }

  const range = relevantRange(text, fileName, callStart);
  const segmentStart = range?.start ?? 0;
  const segmentEnd = range?.end ?? text.length;

  let offset = segmentStart;
  // Skip a shebang line when inserting at the very top of a plain file.
  if (segmentStart === 0 && text.startsWith('#!')) {
    const nl = text.indexOf('\n');
    offset = nl === -1 ? text.length : nl + 1;
  }

  let inImport = false;
  let cursor = offset;
  while (cursor < segmentEnd) {
    const lineEnd = Math.min(segmentEnd, text.indexOf('\n', cursor) === -1 ? segmentEnd : text.indexOf('\n', cursor));
    const line = text.slice(cursor, lineEnd);
    const trimmed = line.trim();

    if (inImport) {
      offset = lineEnd + 1;
      if (/['"]/.test(line) || trimmed.includes(';')) { inImport = false; }
      cursor = lineEnd + 1;
      continue;
    }
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      offset = lineEnd + 1;
      cursor = lineEnd + 1;
      continue;
    }
    if (/^import\b/.test(trimmed)) {
      offset = lineEnd + 1;
      inImport = !/['"]/.test(line) && !trimmed.includes(';');
      cursor = lineEnd + 1;
      continue;
    }
    break;
  }
  return Math.min(offset, segmentEnd);
}

export interface ConversionResult {
  text: string;
  count: number;
  importInserted: boolean;
}

/**
 * Rewrite the given calls in `text` to logger calls and insert the logger
 * import when needed. Returns the new text and how many calls converted.
 */
export function transformTextForLogger(
  text: string,
  fileName: string,
  calls: ConvertibleCall[],
  options: LoggerOptions,
): ConversionResult {
  if (!isValidLoggerExpression(options.name)) {
    return { text, count: 0, importInserted: false };
  }
  const loggerName = options.name.trim();
  const newline = text.includes('\r\n') ? '\r\n' : '\n';

  interface Edit { start: number; end: number; newText: string; insert: boolean }
  const edits: Edit[] = [];
  const sortedCalls = [...calls].sort((a, b) => a.start - b.start);

  for (const call of sortedCalls) {
    if (call.isStatement === false) { continue; }
    const level = loggerLevelFor(call.method, options.levelMap ?? {});
    if (!level) { continue; }
    const slice = text.slice(call.start, call.end);
    const paren = slice.indexOf('(');
    if (paren === -1) { continue; }
    edits.push({
      start: call.start,
      end: call.start + paren,
      newText: `${loggerName}.${level}`,
      insert: false,
    });
  }

  if (edits.length === 0) {
    return { text, count: 0, importInserted: false };
  }

  const firstCall = sortedCalls.find((c) => edits.some((e) => e.start === c.start));
  let importInserted = false;
  const insertion = findLoggerImportInsertion(text, fileName, { ...options, name: loggerName }, firstCall?.start);
  if (insertion !== undefined) {
    edits.push({
      start: insertion,
      end: insertion,
      newText: `${buildLoggerImportStatement({ ...options, name: loggerName })}${newline}`,
      insert: true,
    });
    importInserted = true;
  }

  // Apply back-to-front; for equal starts, replacements (end > start) go
  // first so an import inserted at the same offset lands before the call.
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let result = text;
  for (const edit of edits) {
    result = result.slice(0, edit.start) + edit.newText + result.slice(edit.end);
  }
  return { text: result, count: edits.filter((e) => !e.insert).length, importInserted };
}

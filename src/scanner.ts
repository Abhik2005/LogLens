/**
 * Parsers that find console.* calls in JS/TS source text.
 *
 * The primary parser is AST-based (TypeScript compiler API): it handles
 * optional chaining, bracket access, `window.console`, destructured and
 * variable aliases, regex literals, and JSX correctly. A string/comment
 * aware text scanner is kept as a fallback (`logLens.parser: "text"`),
 * and framework files (.vue/.svelte/.astro/.mdx) are handled by masking
 * everything outside script blocks so AST offsets map 1:1 to the file.
 */
import * as ts from 'typescript';
import { findSensitiveTerms } from './sensitive';

export interface LogCall {
  /** e.g. "log", "warn", "error", or "debugger" */
  method: string;
  /** Offset of the `c` in `console` (or of `debugger`) */
  start: number;
  /** Offset just past the closing paren (and the `;` when present) */
  end: number;
  /** 0-based line of `start` */
  startLine: number;
  /** 0-based line of the closing paren */
  endLine: number;
  /** Whitespace-collapsed, truncated preview of the statement */
  snippet: string;
  /** Sensitive-term labels detected in the call arguments (if any). */
  sensitive?: string[];
  /** True when the call is a standalone expression statement. */
  isStatement?: boolean;
}

export type LogSeverity = 'error' | 'warn' | 'other';

export function severityFor(method: string): LogSeverity {
  if (method === 'error' || method === 'assert') { return 'error'; }
  if (method === 'warn') { return 'warn'; }
  return 'other';
}

function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') { starts.push(i + 1); }
  }
  return starts;
}

function lineAtOffset(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (starts[mid] <= offset) { lo = mid; } else { hi = mid - 1; }
  }
  return lo;
}

/** If a string/comment/template starts at `i`, return the offset just past it, else -1. */
function skipStringLike(text: string, i: number): number {
  const ch = text[i];
  if (ch === '/' && text[i + 1] === '/') {
    const nl = text.indexOf('\n', i);
    return nl === -1 ? text.length : nl;
  }
  if (ch === '/' && text[i + 1] === '*') {
    const end = text.indexOf('*/', i + 2);
    return end === -1 ? text.length : end + 2;
  }
  if (ch === "'" || ch === '"') {
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === ch) { return j + 1; }
      if (text[j] === '\n') { return j; }
      j++;
    }
    return text.length;
  }
  if (ch === '`') {
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === '`') { return j + 1; }
      if (text[j] === '$' && text[j + 1] === '{') {
        // Skip the ${ ... } expression, honoring nesting and nested strings.
        let depth = 1;
        j += 2;
        while (j < text.length && depth > 0) {
          const skipped = skipStringLike(text, j);
          if (skipped > j) { j = skipped; continue; }
          if (text[j] === '{') { depth++; }
          else if (text[j] === '}') { depth--; }
          j++;
        }
        continue;
      }
      j++;
    }
    return text.length;
  }
  return -1;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const skipped = skipStringLike(text, i);
    if (skipped > i) { i = skipped; continue; }
    if (text[i] === '(') { depth++; }
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) { return i; }
    }
    i++;
  }
  return -1;
}

function hasWordBoundaryBefore(text: string, i: number): boolean {
  if (i === 0) { return true; }
  const prev = text[i - 1];
  return !isIdentChar(prev) && prev !== '.';
}

interface CommentInfo {
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  text: string;
}

/** Collect real comments (skipping strings/templates) for ignore directives. */
function collectComments(text: string, lineStarts: number[]): CommentInfo[] {
  const comments: CommentInfo[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      const end = nl === -1 ? text.length : nl;
      comments.push({
        start: i,
        end,
        startLine: lineAtOffset(lineStarts, i),
        endLine: lineAtOffset(lineStarts, Math.max(i, end - 1)),
        text: text.slice(i, end),
      });
      i = end;
      continue;
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close === -1 ? text.length : close + 2;
      comments.push({
        start: i,
        end,
        startLine: lineAtOffset(lineStarts, i),
        endLine: lineAtOffset(lineStarts, Math.max(i, end - 1)),
        text: text.slice(i, end),
      });
      i = end;
      continue;
    }
    const skipped = skipStringLike(text, i);
    i = skipped > i ? skipped : i + 1;
  }
  return comments;
}

const IGNORE_SAME_LINE = /loglens-ignore(?![-\w])/;
const IGNORE_NEXT_LINE = /loglens-ignore-next-line/;
const DISABLE_FILE = /loglens-disable-file/;
const ESLINT_DISABLE_NEXT_LINE = /eslint-disable-next-line\s+no-console\b/;
const ESLINT_DISABLE = /eslint-disable(?![-\w])\s+no-console\b/;

function isCallIgnored(call: LogCall, comments: CommentInfo[]): boolean {
  for (const comment of comments) {
    if (IGNORE_NEXT_LINE.test(comment.text) && comment.endLine === call.startLine - 1) {
      return true;
    }
    if (ESLINT_DISABLE_NEXT_LINE.test(comment.text) && comment.endLine === call.startLine - 1) {
      return true;
    }
    const onCallLine = comment.startLine <= call.startLine && comment.endLine >= call.startLine;
    if (onCallLine && IGNORE_SAME_LINE.test(comment.text)) {
      return true;
    }
    // `eslint-disable no-console`: suppresses everything after the comment.
    if (ESLINT_DISABLE.test(comment.text) && comment.start <= call.start) {
      return true;
    }
  }
  return false;
}

/** Legacy text scanner (fallback when `logLens.parser` is "text"). */
export function parseConsoleCallsLegacy(
  text: string,
  methods: ReadonlySet<string>,
  includeDebugger = false,
): LogCall[] {
  const calls: LogCall[] = [];
  const lineStarts = computeLineStarts(text);
  let i = 0;

  while (i < text.length) {
    const skipped = skipStringLike(text, i);
    if (skipped > i) { i = skipped; continue; }

    // Optional: standalone `debugger;` statements.
    if (
      includeDebugger &&
      text.startsWith('debugger', i) &&
      hasWordBoundaryBefore(text, i) &&
      !isIdentChar(text[i + 8] ?? '')
    ) {
      let end = i + 8;
      let k = end;
      while (text[k] === ' ' || text[k] === '\t') { k++; }
      if (text[k] === ';') { end = k + 1; }
      calls.push({
        method: 'debugger',
        start: i,
        end,
        startLine: lineAtOffset(lineStarts, i),
        endLine: lineAtOffset(lineStarts, end - 1),
        snippet: text.slice(i, end).trim(),
        isStatement: text.slice(text.lastIndexOf('\n', i - 1) + 1, i).trim() === '',
      });
      i = end;
      continue;
    }

    if (text.startsWith('console.', i) && hasWordBoundaryBefore(text, i)) {
      let j = i + 8;
      while (j < text.length && /[A-Za-z]/.test(text[j])) { j++; }
      const method = text.slice(i + 8, j);
      if (method && methods.has(method)) {
        let k = j;
        while (k < text.length && /\s/.test(text[k])) { k++; }
        if (text[k] === '(') {
          const close = findMatchingParen(text, k);
          if (close !== -1) {
            let end = close + 1;
            let s = end;
            while (text[s] === ' ' || text[s] === '\t') { s++; }
            if (text[s] === ';') { end = s + 1; }
            const raw = text.slice(i, close + 1).replace(/\s+/g, ' ').trim();
            const lineStartLegacy = text.lastIndexOf('\n', i - 1) + 1;
            const lineNlLegacy = text.indexOf('\n', end);
            const lineEndLegacy = lineNlLegacy === -1 ? text.length : lineNlLegacy;
            calls.push({
              method,
              start: i,
              end,
              startLine: lineAtOffset(lineStarts, i),
              endLine: lineAtOffset(lineStarts, close),
              snippet: raw.length > 100 ? `${raw.slice(0, 100)}…` : raw,
              isStatement:
                text.slice(lineStartLegacy, i).trim() === '' &&
                text.slice(end, lineEndLegacy).trim() === '',
            });
            i = end;
            continue;
          }
        }
      }
      i = j > i + 8 ? j : i + 1;
      continue;
    }

    i++;
  }

  const comments = collectComments(text, lineStarts);
  if (comments.some((comment) => DISABLE_FILE.test(comment.text))) {
    return [];
  }
  return calls.filter((call) => !isCallIgnored(call, comments));
}

export type ParserKind = 'ast' | 'text';

export interface ParseLogOptions {
  fileName?: string;
  parser?: ParserKind;
  /** Attach `sensitive` labels to calls (default true). */
  sensitiveDetection?: boolean;
  /** Extra user regex/literal patterns for sensitive detection. */
  sensitivePatterns?: readonly string[];
}

export interface ScriptRange {
  start: number;
  end: number;
  kind: 'js' | 'jsx' | 'ts' | 'tsx';
}

const FRAMEWORK_EXTENSIONS = new Set(['.vue', '.svelte', '.astro', '.mdx']);
const GLOBAL_CONSOLE_HOSTS = new Set(['window', 'globalThis', 'global', 'self']);

function extensionOf(fileName: string): string {
  const normalized = fileName.replaceAll('\\', '/');
  const dot = normalized.lastIndexOf('.');
  return dot >= 0 ? normalized.slice(dot).toLowerCase() : '';
}

type ScriptKindName = ScriptRange['kind'];

function scriptKindFromInfo(info: string): ScriptKindName {
  const token = info.trim().split(/\s+/)[0]?.toLowerCase().replace(/^\{|\}$/g, '') ?? '';
  if (token === 'ts' || token === 'typescript' || token === 'text/typescript') { return 'ts'; }
  if (token === 'tsx') { return 'tsx'; }
  if (token === 'jsx') { return 'jsx'; }
  return 'js';
}

function tsScriptKind(kind: ScriptKindName): ts.ScriptKind {
  switch (kind) {
    case 'ts': return ts.ScriptKind.TS;
    case 'tsx': return ts.ScriptKind.TSX;
    case 'jsx': return ts.ScriptKind.JSX;
    default: return ts.ScriptKind.JS;
  }
}

function scriptKindForExtension(extension: string): ScriptKindName {
  switch (extension) {
    case '.ts': case '.mts': case '.cts': return 'ts';
    case '.tsx': return 'tsx';
    case '.jsx': return 'jsx';
    default: return 'js';
  }
}

function scriptTagRanges(text: string): ScriptRange[] {
  const ranges: ScriptRange[] = [];
  const tagPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(text)) !== null) {
    const attrs = match[1] ?? '';
    const lang = /\blang\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
      ?? /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
      ?? '';
    const contentStart = match.index + match[0].indexOf('>') + 1;
    ranges.push({
      start: contentStart,
      end: contentStart + match[2].length,
      kind: scriptKindFromInfo(lang),
    });
  }
  return ranges;
}

function astroFrontmatterRange(text: string): ScriptRange | null {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) { return null; }
  const contentStart = match.index + match[0].indexOf(match[1]);
  return { start: contentStart, end: contentStart + match[1].length, kind: 'ts' };
}

const MDX_CODE_INFO = /^(?:js|jsx|ts|tsx|javascript|typescript|mjs|cjs|mts|cts)$/i;

function mdxRanges(text: string): ScriptRange[] {
  const ranges: ScriptRange[] = [];
  const lines = text.split('\n');
  let offset = 0;
  let fenceMarker: string | null = null;
  let fenceStart = 0;
  let fenceKind: ScriptKindName = 'js';

  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fenceMarker && fence) {
      const info = (fence[2] ?? '').trim().split(/\s+/)[0] ?? '';
      if (MDX_CODE_INFO.test(info)) {
        fenceMarker = fence[1];
        fenceStart = lineStart + line.length + 1;
        fenceKind = scriptKindFromInfo(info);
      }
      continue;
    }
    if (fenceMarker && fence && fence[1][0] === fenceMarker[0] && fence[1].length >= fenceMarker.length) {
      ranges.push({ start: fenceStart, end: Math.max(fenceStart, lineStart), kind: fenceKind });
      fenceMarker = null;
      continue;
    }
    if (!fenceMarker && /^\s*(?:import|export)\b/.test(line)) {
      ranges.push({ start: lineStart, end: lineStart + line.length, kind: 'ts' });
    }
  }
  if (fenceMarker) {
    ranges.push({ start: fenceStart, end: text.length, kind: fenceKind });
  }
  return ranges;
}

/** Script-bearing regions of a framework file (Vue/Svelte/Astro/MDX). */
export function extractScriptRanges(text: string, fileName: string): ScriptRange[] {
  const extension = extensionOf(fileName);
  let ranges: ScriptRange[] = [];
  if (extension === '.vue' || extension === '.svelte') {
    ranges = scriptTagRanges(text);
  } else if (extension === '.astro') {
    const frontmatter = astroFrontmatterRange(text);
    ranges = [...(frontmatter ? [frontmatter] : []), ...scriptTagRanges(text)];
  } else if (extension === '.mdx') {
    ranges = mdxRanges(text);
  }
  return ranges.sort((a, b) => a.start - b.start);
}

/** Blank out everything outside the ranges (preserving length/newlines). */
export function maskNonScriptText(text: string, ranges: ScriptRange[]): string {
  if (ranges.length === 0) { return text; }
  const chars = text.split('');
  const inside = new Array<boolean>(chars.length).fill(false);
  for (const range of ranges) {
    for (let i = Math.max(0, range.start); i < Math.min(chars.length, range.end); i++) {
      inside[i] = true;
    }
  }
  for (let i = 0; i < chars.length; i++) {
    if (!inside[i] && chars[i] !== '\n' && chars[i] !== '\r') { chars[i] = ' '; }
  }
  return chars.join('');
}

function combinedScriptKind(ranges: ScriptRange[]): ScriptKindName {
  if (ranges.some((r) => r.kind === 'tsx')) { return 'tsx'; }
  if (ranges.some((r) => r.kind === 'jsx')) { return 'jsx'; }
  if (ranges.some((r) => r.kind === 'ts')) { return 'ts'; }
  return 'js';
}

function parseAstCalls(
  text: string,
  methods: ReadonlySet<string>,
  includeDebugger: boolean,
  kind: ScriptKindName,
): LogCall[] {
  const sourceFile = ts.createSourceFile(
    `loglens.${kind}`,
    text,
    ts.ScriptTarget.Latest,
    true,
    tsScriptKind(kind),
  );
  const lineStarts = computeLineStarts(text);
  const calls: LogCall[] = [];

  const consoleAliases = new Set<string>(['console']);
  const methodAliases = new Map<string, string>();

  const isConsoleObject = (expression: ts.Expression): boolean => {
    if (ts.isIdentifier(expression)) {
      return consoleAliases.has(expression.text);
    }
    if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'console' &&
      ts.isIdentifier(expression.expression)) {
      return GLOBAL_CONSOLE_HOSTS.has(expression.expression.text);
    }
    return false;
  };

  const methodOfExpression = (expression: ts.Expression): string | undefined => {
    if (ts.isIdentifier(expression)) {
      return methodAliases.get(expression.text);
    }
    if (ts.isPropertyAccessExpression(expression)) {
      return isConsoleObject(expression.expression) ? expression.name.text : undefined;
    }
    if (ts.isElementAccessExpression(expression) &&
      ts.isStringLiteral(expression.argumentExpression) &&
      isConsoleObject(expression.expression)) {
      return expression.argumentExpression.text;
    }
    return undefined;
  };

  const collectAliases = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer;
      if (isConsoleObject(init)) {
        if (ts.isIdentifier(node.name)) {
          if (node.name.text !== 'console') { consoleAliases.add(node.name.text); }
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const element of node.name.elements) {
            const property = element.propertyName;
            const method = property
              ? ts.isIdentifier(property) || ts.isStringLiteral(property) ? property.text : undefined
              : ts.isIdentifier(element.name) ? element.name.text : undefined;
            if (method && methods.has(method) && ts.isIdentifier(element.name)) {
              methodAliases.set(element.name.text, method);
            }
          }
        }
      } else if (ts.isIdentifier(node.name)) {
        const method = methodOfExpression(init);
        if (method && methods.has(method)) {
          methodAliases.set(node.name.text, method);
        }
      }
    }
    ts.forEachChild(node, collectAliases);
  };
  // A few passes so alias chains (`const c = console; const { log } = c;`) resolve.
  for (let pass = 0; pass < 3; pass++) { collectAliases(sourceFile); }

  const extendedEnd = (node: ts.Node): number => {
    let end = node.getEnd();
    const parent = node.parent;
    if (parent && ts.isExpressionStatement(parent)) {
      return Math.max(end, parent.getEnd());
    }
    let k = end;
    while (text[k] === ' ' || text[k] === '\t') { k++; }
    if (text[k] === ';') { end = k + 1; }
    return end;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const method = methodOfExpression(node.expression);
      if (method && methods.has(method)) {
        const start = node.getStart(sourceFile);
        const end = extendedEnd(node);
        const raw = text.slice(start, node.getEnd()).replace(/\s+/g, ' ').trim();
        calls.push({
          method,
          start,
          end,
          startLine: lineAtOffset(lineStarts, start),
          endLine: lineAtOffset(lineStarts, Math.max(start, end - 1)),
          snippet: raw.length > 100 ? `${raw.slice(0, 100)}…` : raw,
          isStatement: !!node.parent && ts.isExpressionStatement(node.parent),
        });
      }
    } else if (includeDebugger && ts.isDebuggerStatement(node)) {
      const start = node.getStart(sourceFile);
      const end = extendedEnd(node);
      calls.push({
        method: 'debugger',
        start,
        end,
        startLine: lineAtOffset(lineStarts, start),
        endLine: lineAtOffset(lineStarts, Math.max(start, end - 1)),
        snippet: text.slice(start, end).trim(),
        isStatement: true,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  calls.sort((a, b) => a.start - b.start);
  const comments = collectComments(text, lineStarts);
  if (comments.some((comment) => DISABLE_FILE.test(comment.text))) {
    return [];
  }
  return calls.filter((call) => !isCallIgnored(call, comments));
}

/**
 * Find log calls in `text`. `options.fileName` selects framework handling
 * and the script kind; `options.parser` chooses the AST parser (default)
 * or the legacy text scanner.
 */
export function parseLogCalls(
  text: string,
  methods: ReadonlySet<string>,
  includeDebugger = false,
  options: ParseLogOptions = {},
): LogCall[] {
  const fileName = options.fileName ?? 'file.ts';
  const extension = extensionOf(fileName);
  let sourceText = text;
  let kind = scriptKindForExtension(extension);

  if (FRAMEWORK_EXTENSIONS.has(extension)) {
    const ranges = extractScriptRanges(text, fileName);
    if (ranges.length > 0) {
      sourceText = maskNonScriptText(text, ranges);
      kind = combinedScriptKind(ranges);
    }
  }

  let calls: LogCall[];
  if (options.parser === 'text') {
    calls = parseConsoleCallsLegacy(sourceText, methods, includeDebugger);
  } else {
    try {
      calls = parseAstCalls(sourceText, methods, includeDebugger, kind);
    } catch {
      calls = parseConsoleCallsLegacy(sourceText, methods, includeDebugger);
    }
  }

  if (options.sensitiveDetection !== false) {
    const patterns = options.sensitivePatterns ?? [];
    for (const call of calls) {
      const terms = findSensitiveTerms(
        sourceText.slice(call.start, call.end),
        patterns,
      );
      if (terms.length > 0) { call.sensitive = terms; }
    }
  }
  return calls;
}

/** Find log calls in plain JS/TS text (AST parser by default). */
export function parseConsoleCalls(
  text: string,
  methods: ReadonlySet<string>,
  includeDebugger = false,
  options: ParseLogOptions = {},
): LogCall[] {
  return parseLogCalls(text, methods, includeDebugger, options);
}

/**
 * Lines that hold a commented-out console call, e.g. `// console.log(x)`.
 * Returns the [start, end) offsets of the `//` marker (plus one following
 * space when present) on each such line — used to uncomment them.
 */
export function findCommentedConsoleMarkers(text: string): Array<{ start: number; end: number }> {
  const markers: Array<{ start: number; end: number }> = [];
  const lines = text.split('\n');
  let offset = 0;
  for (const line of lines) {
    const match = /^(\s*)\/\/ ?(console\.\w+\s*\()/.exec(line);
    if (match) {
      const markerStart = offset + match[1].length;
      markers.push({ start: markerStart, end: markerStart + match[0].length - match[2].length });
    }
    offset += line.length + 1;
  }
  return markers;
}

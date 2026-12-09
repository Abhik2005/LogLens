/**
 * Pure glob matching + test-file detection used for LogLens excludes.
 * Kept free of the `vscode` import so it can be unit tested in plain Node.
 */

export function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}

function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf('{');
  if (start === -1) { return [pattern]; }
  let depth = 0;
  let end = -1;
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === '{') { depth++; }
    else if (pattern[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end === -1) { return [pattern]; }
  const inner = pattern.slice(start + 1, end);
  // Split on top-level commas only (no nested expansion needed for exclude globs).
  const parts: string[] = [];
  let current = '';
  let nest = 0;
  for (const ch of inner) {
    if (ch === '{') { nest++; }
    if (ch === '}') { nest--; }
    if (ch === ',' && nest === 0) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  parts.push(current);
  const results: string[] = [];
  for (const part of parts) {
    results.push(...expandBraces(pattern.slice(0, start) + part + pattern.slice(end + 1)));
  }
  return results;
}

function globToRegExp(pattern: string): RegExp {
  let source = '^';
  let i = 0;
  while (i < pattern.length) {
    const rest = pattern.slice(i);
    if (rest.startsWith('**/')) {
      source += '(?:.*/)?';
      i += 3;
      continue;
    }
    if (rest === '/**') {
      source += '(?:/.*)?';
      break;
    }
    if (rest.startsWith('**')) {
      source += '.*';
      i += 2;
      continue;
    }
    const ch = pattern[i];
    if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    i++;
  }
  source += '$';
  return new RegExp(source);
}

/** Match one path against one glob pattern (supports `**`, `*`, `?`, `{a,b}`). */
export function matchesPattern(path: string, pattern: string): boolean {
  const normalizedPath = normalizePath(path);
  const normalizedPattern = normalizePath(pattern.trim()).replace(/\/$/, '');
  if (!normalizedPattern) { return false; }
  const fileName = normalizedPath.split('/').pop() ?? normalizedPath;

  for (const expanded of expandBraces(normalizedPattern)) {
    const regex = globToRegExp(expanded);
    if (regex.test(normalizedPath)) { return true; }
    // Patterns without a slash (e.g. `*.test.ts`) match the file name anywhere.
    if (!expanded.includes('/') && regex.test(fileName)) { return true; }
    // A bare directory pattern (e.g. `src/legacy`) matches everything under it.
    if (!expanded.includes('*') && normalizedPath.startsWith(`${expanded}/`)) { return true; }
  }
  return false;
}

export function matchesAnyPattern(path: string, patterns: Iterable<string>): boolean {
  for (const pattern of patterns) {
    if (matchesPattern(path, pattern)) { return true; }
  }
  return false;
}

const TEST_DIR_SEGMENT = /^(?:__tests__|tests?|specs?)$/i;
const TEST_FILE_NAME = /(?:^|\.)(?:test|spec)\.[^./]+$/i;
const TEST_FILE_PREFIX = /^test\.[^./]+$/i;

/** True for common JS/TS test files and files inside test directories. */
export function isTestPath(path: string): boolean {
  const normalized = normalizePath(path);
  const segments = normalized.split('/');
  if (segments.some((segment) => TEST_DIR_SEGMENT.test(segment))) { return true; }
  const fileName = segments[segments.length - 1] ?? normalized;
  return TEST_FILE_NAME.test(fileName) || TEST_FILE_PREFIX.test(fileName);
}

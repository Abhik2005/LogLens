// Plain-Node tests for the compiled scanner (run via `npm test`).
const assert = require('node:assert');
const {
  parseConsoleCalls,
  parseConsoleCallsLegacy,
  parseLogCalls,
  extractScriptRanges,
  findCommentedConsoleMarkers,
} = require('./out/scanner');
const { matchesPattern, matchesAnyPattern, isTestPath } = require('./out/patterns');
const { findSensitiveTerms } = require('./out/sensitive');
const {
  transformTextForLogger,
  loggerLevelFor,
  buildLoggerImportStatement,
} = require('./out/loggerConvert');
const {
  buildReportJson,
  buildReportMarkdown,
  buildReportCsv,
  buildEslintFlatConfig,
  buildEslintLegacyConfig,
  buildPreCommitHook,
} = require('./out/tooling');

const METHODS = new Set(['log', 'debug', 'info', 'dir', 'table', 'trace', 'warn', 'error']);

// 1. Finds a simple call and a multi-line call, with correct ranges.
{
  const src = [
    "console.log('hello');",
    'console.warn(',
    '  user,',
    '  { nested: fn(1, 2) },',
    ');',
    "const x = 'console.log(not real)';",
    "// console.log('commented out');",
    "const t = `console.log(${alsoNotReal})`;",
  ].join('\n');
  const calls = parseConsoleCalls(src, METHODS);
  assert.strictEqual(calls.length, 2, `expected 2 calls, got ${calls.length}: ${JSON.stringify(calls)}`);
  assert.strictEqual(calls[0].method, 'log');
  assert.strictEqual(calls[0].startLine, 0);
  assert.strictEqual(src.slice(calls[0].start, calls[0].end), "console.log('hello');");
  assert.strictEqual(calls[1].method, 'warn');
  assert.strictEqual(calls[1].startLine, 1);
  assert.strictEqual(calls[1].endLine, 4);
}

// 2. Method filtering: warn/error excluded when not configured.
{
  const src = "console.log(a);\nconsole.error(b);\nconsole.debug(c);";
  const calls = parseConsoleCalls(src, new Set(['log', 'debug']));
  assert.deepStrictEqual(calls.map((c) => c.method), ['log', 'debug']);
}

// 3. Parens inside strings don't break matching; `foo.console.log` ignored.
{
  const src = "console.log(') not the end');\nfoo.console.log(x);";
  const calls = parseConsoleCalls(src, METHODS);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(src.slice(calls[0].start, calls[0].end), "console.log(') not the end');");
}

// 4. No trailing semicolon (ASI style).
{
  const src = "console.log(x)\nfoo()";
  const calls = parseConsoleCalls(src, METHODS);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(src.slice(calls[0].start, calls[0].end), 'console.log(x)');
}

// 5. debugger statements only when opted in.
{
  const src = 'debugger;\nconsole.log(1);';
  assert.strictEqual(parseConsoleCalls(src, METHODS, false).length, 1);
  const withDebugger = parseConsoleCalls(src, METHODS, true);
  assert.strictEqual(withDebugger.length, 2);
  assert.strictEqual(withDebugger[0].method, 'debugger');
}

// 6. Commented-out markers for the uncomment path.
{
  const src = "// console.log(x);\n  // console.warn(y);\nconsole.log(z);";
  const markers = findCommentedConsoleMarkers(src);
  assert.strictEqual(markers.length, 2);
  assert.strictEqual(src.slice(markers[0].start, markers[0].end), '// ');
}

// 7. Ignore directives: same-line, next-line, eslint, and file-wide.
{
  const src = [
    "console.log('same-line'); // loglens-ignore",
    '// loglens-ignore-next-line',
    "console.log('next-line');",
    "console.log('kept');",
    "/* loglens-ignore */ console.log('block-same-line');",
    'const s = "// loglens-ignore-next-line";',
    "console.log('after-string');",
    '// eslint-disable-next-line no-console',
    "console.log('eslint-next');",
  ].join('\n');
  const calls = parseConsoleCalls(src, METHODS);
  assert.deepStrictEqual(
    calls.map((c) => c.snippet),
    ["console.log('kept')", "console.log('after-string')"],
    `ignore directives failed: ${JSON.stringify(calls.map((c) => c.snippet))}`,
  );
}

{
  const src = "// loglens-disable-file\nconsole.log(1);\nconsole.log(2);";
  assert.strictEqual(parseConsoleCalls(src, METHODS).length, 0);
}

// 8. Glob patterns + test-file detection.
{
  assert.strictEqual(matchesPattern('src/api/users.ts', 'src/api/**'), true);
  assert.strictEqual(matchesPattern('src/api/users.ts', '**/api/**'), true);
  assert.strictEqual(matchesPattern('src/api/users.ts', '**/*.test.ts'), false);
  assert.strictEqual(matchesPattern('src/api/users.test.ts', '**/*.test.ts'), true);
  assert.strictEqual(matchesPattern('src/generated/api.ts', '**/generated/**'), true);
  assert.strictEqual(matchesPattern('src/legacy/old.ts', 'src/legacy'), true);
  assert.strictEqual(matchesPattern('a/b/c.spec.tsx', '*.spec.tsx'), true);
  assert.strictEqual(matchesPattern('a/b/c.spec.tsx', '**/*.{test,spec}.{ts,tsx}'), true);
  assert.strictEqual(matchesPattern('src\\api\\users.ts', 'src/api/**'), true);
  assert.strictEqual(matchesAnyPattern('node_modules/pkg/index.js', ['**/node_modules/**', '**/dist/**']), true);

  assert.strictEqual(isTestPath('src/foo.test.ts'), true);
  assert.strictEqual(isTestPath('src/foo.spec.tsx'), true);
  assert.strictEqual(isTestPath('src/__tests__/foo.ts'), true);
  assert.strictEqual(isTestPath('tests/e2e.ts'), true);
  assert.strictEqual(isTestPath('src/latest.ts'), false);
  assert.strictEqual(isTestPath('src/contest.ts'), false);
}

// 9. AST-only forms: optional chaining, bracket access, window/globalThis
// console, aliases (object, destructured, direct), and regex literals.
{
  const src = [
    "console?.log('optional');",
    "console['info']('bracket');",
    "window.console.debug('win');",
    "globalThis.console.table('gt');",
    'const { log: renamed } = console;',
    "renamed('destructured-rename');",
    'const c = console;',
    "c.warn('alias-object');",
    'const direct = console.log;',
    "direct('direct-alias');",
    "console.log(/)/.test('x'));",
    "foo.console.log('ignored');",
  ].join('\n');
  const calls = parseConsoleCalls(src, METHODS);
  assert.deepStrictEqual(
    calls.map((c) => c.method),
    ['log', 'info', 'debug', 'table', 'log', 'warn', 'log', 'log'],
    `AST forms mismatch: ${JSON.stringify(calls.map((c) => [c.method, c.snippet]))}`,
  );
  assert.ok(calls[0].snippet.startsWith('console?.log'));
  assert.strictEqual(src.slice(calls[1].start, calls[1].end), "console['info']('bracket');");
  assert.strictEqual(src.slice(calls[7].start, calls[7].end), "console.log(/)/.test('x'));");
}

// 10. Legacy text fallback still works when selected.
{
  const src = "console.log(a);\nfoo.console.log(b);\nconsole.warn(c);";
  const calls = parseConsoleCallsLegacy(src, METHODS);
  assert.deepStrictEqual(calls.map((c) => c.method), ['log', 'warn']);
  const viaOption = parseLogCalls(src, METHODS, false, { parser: 'text' });
  assert.deepStrictEqual(viaOption.map((c) => c.method), ['log', 'warn']);
}

// 11. Framework files: only script regions are scanned, offsets stay exact.
{
  const vue = [
    "<template><div>{{ console.log('decoy') }}</div></template>",
    '<script lang="ts">',
    "console.log('real');",
    'const answer: number = 42;',
    '</script>',
  ].join('\n');
  const vueCalls = parseLogCalls(vue, METHODS, false, { fileName: 'App.vue' });
  assert.strictEqual(vueCalls.length, 1, `vue: ${JSON.stringify(vueCalls)}`);
  assert.strictEqual(vue.slice(vueCalls[0].start, vueCalls[0].end), "console.log('real');");
  assert.strictEqual(vueCalls[0].startLine, 2);
  assert.strictEqual(extractScriptRanges(vue, 'App.vue').length, 1);

  const svelte = [
    '<script module>',
    "console.info('svelte');",
    '</script>',
    "<p>{console.log('decoy')}</p>",
  ].join('\n');
  const svelteCalls = parseLogCalls(svelte, METHODS, false, { fileName: 'Page.svelte' });
  assert.strictEqual(svelteCalls.length, 1, `svelte: ${JSON.stringify(svelteCalls)}`);
  assert.strictEqual(svelteCalls[0].method, 'info');

  const astro = [
    '---',
    "console.log('frontmatter');",
    '---',
    '<html><body>',
    "<script>console.log('client');</script>",
    '</body></html>',
  ].join('\n');
  const astroCalls = parseLogCalls(astro, METHODS, false, { fileName: 'index.astro' });
  assert.strictEqual(astroCalls.length, 2, `astro: ${JSON.stringify(astroCalls)}`);
  assert.strictEqual(astro.slice(astroCalls[0].start, astroCalls[0].end), "console.log('frontmatter');");
  assert.strictEqual(astro.slice(astroCalls[1].start, astroCalls[1].end), "console.log('client');");

  const mdx = [
    "# Title mentioning console.log('prose')",
    '',
    '```ts',
    "console.log('fence');",
    '```',
    '',
    "import { x } from './x';",
    '',
    "Inline {console.log('ignored-inline')} in prose.",
  ].join('\n');
  const mdxCalls = parseLogCalls(mdx, METHODS, false, { fileName: 'post.mdx' });
  assert.strictEqual(mdxCalls.length, 1, `mdx: ${JSON.stringify(mdxCalls)}`);
  assert.strictEqual(mdx.slice(mdxCalls[0].start, mdxCalls[0].end), "console.log('fence');");
}

// 12. Sensitive-data detection.
{
  assert.ok(findSensitiveTerms("console.log(password)").includes('password'));
  assert.ok(findSensitiveTerms("console.log(user.apiKey)").includes('api key'));
  assert.ok(findSensitiveTerms("console.log(accessToken)").includes('access token'));
  assert.ok(findSensitiveTerms("console.log({ clientSecret: x })").includes('client secret'));
  assert.ok(findSensitiveTerms("console.log('Authorization: Bearer abc')").includes('authorization'));
  assert.ok(findSensitiveTerms("console.log(sessionId)").includes('session'));
  assert.ok(findSensitiveTerms("console.log(req.headers.cookie)").includes('cookie'));
  assert.ok(findSensitiveTerms("console.log({ password })").includes('password'));
  assert.deepStrictEqual(findSensitiveTerms('console.log(author)'), []);
  assert.deepStrictEqual(findSensitiveTerms('console.log(tokenizeWord)'), []);
  assert.deepStrictEqual(findSensitiveTerms('console.log(user.name)'), []);
  assert.ok(findSensitiveTerms('console.log(ssn)', ['ssn|social']).includes('ssn|social'));

  const calls = parseConsoleCalls(
    "console.log(user.password);\nconsole.log('clean');",
    METHODS,
  );
  assert.deepStrictEqual(calls[0].sensitive, ['password']);
  assert.strictEqual(calls[1].sensitive, undefined);

  const disabled = parseConsoleCalls("console.log(password);", METHODS, false, {
    sensitiveDetection: false,
  });
  assert.strictEqual(disabled[0].sensitive, undefined);
}

// 13. Logger conversion (pure transform).
{
  const opts = { name: 'logger', importPath: './logger' };
  assert.strictEqual(loggerLevelFor('log'), 'debug');
  assert.strictEqual(loggerLevelFor('log', { log: 'info' }), 'info');
  assert.strictEqual(loggerLevelFor('error'), 'error');
  assert.strictEqual(loggerLevelFor('debugger'), undefined);
  assert.strictEqual(loggerLevelFor('nope'), undefined);
  assert.strictEqual(
    buildLoggerImportStatement(opts),
    "import { logger } from './logger';",
  );

  const src = "console.log('hi');\nconsole.error('bad');";
  const calls = parseConsoleCalls(src, METHODS);
  const converted = transformTextForLogger(src, 'a.ts', calls, opts);
  assert.strictEqual(converted.count, 2);
  assert.strictEqual(converted.importInserted, true);
  assert.strictEqual(
    converted.text,
    "import { logger } from './logger';\nlogger.debug('hi');\nlogger.error('bad');",
  );

  const already = "import { logger } from './lib/logger';\nconsole.log('hi');";
  const alreadyCalls = parseConsoleCalls(already, METHODS);
  const alreadyConverted = transformTextForLogger(already, 'a.ts', alreadyCalls, opts);
  assert.strictEqual(alreadyConverted.importInserted, false);
  assert.strictEqual((alreadyConverted.text.match(/^import/gm) ?? []).length, 1);
  assert.ok(alreadyConverted.text.includes("logger.debug('hi')"));

  const custom = transformTextForLogger("console.log('hi');", 'a.ts', parseConsoleCalls("console.log('hi');", METHODS), {
    name: 'log',
    importStatement: "import log from './log'",
    levelMap: { log: 'info' },
  });
  assert.strictEqual(custom.text, "import log from './log';\nlog.info('hi');");

  const aliasSrc = "const { log } = console;\nlog('aliased');";
  const aliasConverted = transformTextForLogger(aliasSrc, 'a.ts', parseConsoleCalls(aliasSrc, METHODS), opts);
  assert.strictEqual(aliasConverted.count, 1);
  assert.ok(aliasConverted.text.includes("logger.debug('aliased')"));

  const vue = "<script lang=\"ts\">\nconsole.log('vue');\n</script>";
  const vueConverted = transformTextForLogger(vue, 'App.vue', parseLogCalls(vue, METHODS, false, { fileName: 'App.vue' }), opts);
  assert.strictEqual(vueConverted.count, 1);
  assert.ok(vueConverted.text.includes("import { logger } from './logger';"));
  assert.ok(vueConverted.text.indexOf("import { logger }") > vueConverted.text.indexOf('<script'));
  assert.ok(vueConverted.text.includes("logger.debug('vue')"));

  const invalid = transformTextForLogger("console.log('x');", 'a.ts', parseConsoleCalls("console.log('x');", METHODS), { name: 'not valid!' });
  assert.strictEqual(invalid.count, 0);

  // Nested/value uses are not rewritten (only standalone statements).
  const nestedSrc = "foo(console.log('nested'));\nconsole.log('stmt');";
  const nested = transformTextForLogger(nestedSrc, 'a.ts', parseConsoleCalls(nestedSrc, METHODS), opts);
  assert.strictEqual(nested.count, 1);
  assert.ok(nested.text.includes("foo(console.log('nested'))"));
  assert.ok(nested.text.includes("logger.debug('stmt')"));
}

// 14. Report + config/hook builders.
{
  const entries = [
    { file: 'src/a.ts', line: 3, method: 'log', snippet: 'console.log(password)', sensitive: ['password'] },
    { file: 'src/b.ts', line: 7, method: 'warn', snippet: 'console.warn("hi", x)' },
  ];
  const json = JSON.parse(buildReportJson(entries, '2026-01-01T00:00:00.000Z'));
  assert.strictEqual(json.summary.total, 2);
  assert.strictEqual(json.summary.files, 2);
  assert.strictEqual(json.summary.sensitive, 1);
  assert.deepStrictEqual(json.entries[0].sensitive, ['password']);
  assert.strictEqual(json.entries[1].sensitive, undefined);

  const markdown = buildReportMarkdown(entries, '2026-01-01T00:00:00.000Z');
  assert.ok(markdown.includes('🔐 password'));
  assert.ok(markdown.includes('console.log(password)'));
  assert.ok(markdown.includes('`console.warn`: 1'));

  const csv = buildReportCsv(entries);
  assert.ok(csv.startsWith('file,line,method,sensitive,snippet\n'));
  assert.ok(csv.includes('"console.warn(""hi"", x)"'));

  const flat = buildEslintFlatConfig(new Set(['log', 'debug', 'info']));
  assert.ok(flat.includes("'no-console': ['warn', { allow: ['warn', 'error', 'assert'] }]"));
  const flatAll = buildEslintFlatConfig(new Set(['log', 'warn', 'error']));
  assert.ok(flatAll.includes("'no-console': ['warn', { allow: ['assert'] }]"));

  const legacy = JSON.parse(buildEslintLegacyConfig(new Set(['log'])));
  assert.deepStrictEqual(legacy.rules['no-console'], ['warn', { allow: ['warn', 'error', 'assert'] }]);

  const hook = buildPreCommitHook(new Set(['log', 'debug']));
  assert.ok(hook.startsWith('#!/usr/bin/env sh'));
  assert.ok(hook.includes('console\\.'));
  assert.ok(hook.includes('(log|debug)'));
  assert.ok(hook.includes('loglens-ignore'));
}

console.log('All scanner tests passed ✅');

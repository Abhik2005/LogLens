// Demo file for LogLens — open me in the Extension Development Host and
// watch the LogLens sidebar + editor highlights light up.
//
// Try: click a log in the sidebar to jump here, use "Delete all in file"
// from the CodeLens above the first log, hover a log for quick actions,
// or run "LogLens: Delete Selected Logs…" from the panel toolbar.

function fetchUser(id) {
  const user = { id, name: 'Ada' };
  console.warn('deprecated endpoint, migrate soon');
  return user;
}

function renderUser(user) {
  const notALog = "console.log('this string is not a log')";
  // console.log('this commented-out log is ignored by the scanner');
  console.log('intentional log kept via directive'); // loglens-ignore
  // loglens-ignore-next-line
  console.log('also kept via directive');
  return notALog.length;
}

// AST parser forms (Tier 2): all of these are detected now.
function astForms() {
  console?.log('optional chaining');
  console['info']('bracket access');
  window.console.debug('window.console');
  const { log: renamed } = console;
  renamed('destructured alias');
  const c = console;
  c.log('console-object alias');
}

const user = fetchUser(42);
renderUser(user);
astForms();

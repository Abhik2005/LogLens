/**
 * Detection of sensitive terms in log-call text (identifiers, property
 * names, and string contents). Pure and VS Code-free for unit testing.
 */

const PART_LABELS = new Map<string, string>([
  ['password', 'password'],
  ['passwd', 'password'],
  ['pwd', 'password'],
  ['secret', 'secret'],
  ['secrets', 'secret'],
  ['token', 'token'],
  ['tokens', 'token'],
  ['credential', 'credentials'],
  ['credentials', 'credentials'],
  ['authorization', 'authorization'],
  ['authorisation', 'authorization'],
  ['auth', 'authorization'],
  ['cookie', 'cookie'],
  ['cookies', 'cookie'],
  ['session', 'session'],
  ['sessions', 'session'],
]);

const COMBINED_LABELS = new Map<string, string>([
  ['apikey', 'api key'],
  ['accesskey', 'access key'],
  ['accesstoken', 'access token'],
  ['refreshtoken', 'refresh token'],
  ['authtoken', 'auth token'],
  ['clientsecret', 'client secret'],
  ['privatekey', 'private key'],
  ['secretkey', 'secret'],
  ['passwordhash', 'password'],
  ['sessionid', 'session'],
  ['sessiontoken', 'session token'],
]);

function splitIdentifier(token: string): string[] {
  const parts = token.match(/[A-Z]+(?=[A-Z][a-z]|$)|[A-Z]?[a-z]+|[0-9]+/g) ?? [];
  return parts.map((part) => part.toLowerCase());
}

function analyzeToken(token: string, labels: Set<string>): void {
  const combined = token.toLowerCase().replace(/[^a-z0-9]/g, '');
  const combinedLabel = COMBINED_LABELS.get(combined);
  if (combinedLabel) {
    labels.add(combinedLabel);
    return;
  }
  for (const part of splitIdentifier(token)) {
    const label = PART_LABELS.get(part);
    if (label) { labels.add(label); }
  }
}

/**
 * Return the sensitive-term labels found in `text`.
 * Custom patterns are treated as case-insensitive regex sources when they
 * compile as such, otherwise as literal substrings; the pattern itself is
 * used as the label.
 */
export function findSensitiveTerms(
  text: string,
  customPatterns: readonly string[] = [],
): string[] {
  const labels = new Set<string>();

  for (const pattern of customPatterns) {
    const trimmed = pattern.trim();
    if (!trimmed) { continue; }
    let matched = false;
    try {
      matched = new RegExp(trimmed, 'i').test(text);
    } catch {
      matched = text.toLowerCase().includes(trimmed.toLowerCase());
    }
    if (matched) { labels.add(trimmed); }
  }

  const tokens = text.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
  for (const token of tokens) {
    analyzeToken(token, labels);
  }
  return [...labels];
}

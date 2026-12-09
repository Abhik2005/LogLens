// Generates README.vsix.md from README.md for local .vsix packaging.
// The GitHub README embeds demo images via relative paths, which vsce can
// only rewrite when a repository/base URL is configured. Until then, the
// packaged README drops image embeds and local links (the image assets are
// still shipped under media/ for marketplace screenshot upload).
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
let text = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

// Drop standalone image embeds.
text = text.replace(/^!\[.*\]\(.*\)\s*\n/gm, '');

// Turn remaining relative markdown links into plain text.
text = text.replace(/\[([^\]]+)\]\((?!https?:)[^)]+\)/g, '$1');

fs.writeFileSync(path.join(root, 'README.vsix.md'), text);
console.log('wrote README.vsix.md');

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// The release workflow publishes a version's CHANGELOG.md entry as its GitHub
// release notes. An entry is the text under a `## <version>` heading (the
// version may be in brackets and followed by a date), up to the next heading
// of that level. Returns null when the version has no entry or an empty one.
export function releaseNotes(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex(line => /^## \[?([^\]\s]+)\]?/.exec(line)?.[1] === version);
  if (start < 0) return null;
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start + 1, next < 0 ? lines.length : next).join('\n').trim() || null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2];
  const notes = version && releaseNotes(await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), version);
  if (!notes) {
    console.error(version ? `CHANGELOG.md has no entry for ${version}` : 'Usage: node scripts/release-notes.js <version>');
    process.exit(1);
  }
  console.log(notes);
}

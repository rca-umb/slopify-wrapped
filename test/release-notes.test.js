import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { releaseNotes } from '../scripts/release-notes.js';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/release-notes.js', import.meta.url));

const sample = `# Changelog

Intro.

## Unreleased

### Added

- Something new.

## [0.2.0] - 2027-01-02

### Fixed

- A bug.
- Another, with a ## in the middle of the line.

## 0.2.0-beta.1 - 2026-12-20

## 0.1.0 - 2026-12-04

Initial release.
`;

test('release notes are one version\'s changelog entry, without its heading', () => {
  assert.equal(releaseNotes(sample, '0.2.0'), '### Fixed\n\n- A bug.\n- Another, with a ## in the middle of the line.');
  assert.equal(releaseNotes(sample, '0.1.0'), 'Initial release.');
  assert.equal(releaseNotes(sample, 'Unreleased'), '### Added\n\n- Something new.');
  assert.equal(releaseNotes(sample.replaceAll('\n', '\r\n'), '0.1.0'), 'Initial release.');
});

test('a version with no entry, or an empty one, has no release notes', () => {
  assert.equal(releaseNotes(sample, '0.3.0'), null);
  assert.equal(releaseNotes(sample, '0.2'), null, 'a prefix of a version is not that version');
  assert.equal(releaseNotes(sample, '0.2.0-beta.1'), null);
});

test('the script prints an entry of CHANGELOG.md, and fails for a version it does not have', async () => {
  const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const { stdout } = await run(process.execPath, [script, '0.1.0']);
  assert.equal(stdout.trim(), releaseNotes(changelog, '0.1.0'));
  assert.ok(stdout.trim());
  await assert.rejects(run(process.execPath, [script, '0.0.1']), /no entry for 0\.0\.1/);
  await assert.rejects(run(process.execPath, [script]), /Usage/);
});

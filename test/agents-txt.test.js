import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// site/agents.txt tells an AI agent which commands to run for someone. An
// agent follows it to the letter, so a flag or card it names must exist.
test('the instructions for agents name only what the command accepts', async () => {
  const root = new URL('../', import.meta.url);
  const page = await readFile(new URL('site/agents.txt', root), 'utf8');
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const help = spawnSync(process.execPath, [fileURLToPath(new URL('src/cli.js', root)), '--help'], { encoding: 'utf8' }).stdout;

  // --global is npm's flag, not ours.
  const flags = [...new Set(page.match(/--[a-z][a-z-]*/g))].filter(flag => flag !== '--global');
  assert.deepEqual(flags.filter(flag => !new RegExp(`\\s${flag}(?=\\s)`).test(help)), []);

  for (const [, command] of page.matchAll(/^ +slopify-wrapped ([a-z]+)\b/gm)) {
    assert.match(help, new RegExp(`^  ${command}[ \\[<]`, 'm'));
  }

  const cards = text => text.split(/[,\s]+/).filter(Boolean).sort();
  const offered = /One of:\n([\s\S]*?)\n  --/.exec(help)[1];
  const named = /default card is `(\w+)`\. The others are: ([^.]+)\./.exec(page);
  assert.deepEqual(cards(`${named[1]}, ${named[2]}`), cards(offered));

  // The site hands people this address to give their agent.
  const site = await readFile(new URL('site/index.html', root), 'utf8');
  assert.match(site, /data-copy="[^"]*https:\/\/slopifywrapped\.dev\/agents\.txt[ "]/);
  assert.match(site, /href="\/agents\.txt"/);

  assert.ok(page.includes(`npm install --global ${manifest.name}`));
  assert.ok(page.includes(`Node.js ${/\d+\.\d+/.exec(manifest.engines.node)[0]} or later`));
});

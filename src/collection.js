import { randomUUID, randomBytes } from 'node:crypto';
import { link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// A local SQLite write transaction provides a process-owned lock. The OS releases
// it on process exit, including crashes; no stale-lock deletion race is possible.
export async function withCollectionLock(dataDir, operation) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, '.collection-lock.sqlite');
  const handle = await open(path, 'a', 0o600);
  await handle.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (error.errcode !== 5 && error.errcode !== 6) throw error;
        if (Date.now() >= deadline) throw new Error('Another Slopify process is updating this collection. Retry the operation.');
        await delay(25 + Math.floor(Math.random() * 25));
      }
    }
    return await operation();
  } finally {
    // No data is stored in this database. Closing rolls back the empty transaction.
    db.close();
  }
}

async function readKey(path) {
  try {
    const value = (await readFile(path, 'utf8')).trim();
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid local collection key file.');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function getOrCreateKey(dataDir, name) {
  const path = join(dataDir, name);
  const existing = await readKey(path);
  if (existing) return existing;
  return withCollectionLock(dataDir, async () => {
    const winner = await readKey(path);
    if (winner) return winner;
    const id = randomBytes(32).toString('hex');
    await writePrivate(path, `${id}\n`);
    return id;
  });
}

export const machineIdentity = dataDir => getOrCreateKey(dataDir, 'machine-id');
export const mcpSecret = dataDir => getOrCreateKey(dataDir, 'mcp-key');

// Drop just imported records, retaining the machine identity and all agent logs.
export async function resetImports(dataDir) {
  return withCollectionLock(dataDir, async () => {
    try { await unlink(join(dataDir, 'imported.json')); return true; }
    catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
}

export async function writePrivate(path, content, { overwrite = true } = {}) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(content); await file.sync(); }
    finally { await file.close(); }
    // Both publication operations are atomic. link also rejects existing paths,
    // including a competing export that finished while this one was writing.
    if (overwrite) await rename(temporary, path);
    else await link(temporary, path);
  } catch (error) {
    if (!overwrite && error.code === 'EEXIST') throw Object.assign(new Error('Output file already exists. Choose a new filename.'), { code: 'EEXIST' });
    throw new Error('Unable to save output file.');
  } finally { await unlink(temporary).catch(() => {}); }
}

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import pino from 'pino';
import { createDataAgentApp } from '../../src/data-agent/server';
import { openDb } from '../../src/storage/db';
import { migrate } from '../../src/storage/schema';
import { downloadFile, runSkill } from './client';

const TOKEN = 'k'.repeat(32);

async function start() {
  const db = openDb(':memory:');
  migrate(db);
  db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  const stateDir = mkdtempSync(join(tmpdir(), 'wbb-agent-'));
  // The public URL must name the real port, so listen first on a bare server to learn it.
  const probe = (await import('node:net')).createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const app = createDataAgentApp({ db, token: TOKEN, publicUrl: base, stateDir, log: pino({ level: 'silent' }) });
  const server = app.listen(port, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return { base, stateDir, server };
}

let running: Awaited<ReturnType<typeof start>>;
beforeEach(async () => { running = await start(); });
afterEach(async () => { await new Promise<void>((resolve) => running.server.close(() => resolve())); });

test('health answers without a token', async () => {
  const res = await fetch(`${running.base}/healthz`);
  expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { ok: true } });
});

test('the agent card is public and lists exactly the snapshot skill', async () => {
  const res = await fetch(`${running.base}/.well-known/agent-card.json`);
  const card = await res.json() as { skills: { id: string }[] };
  expect({ status: res.status, skills: card.skills.map((s) => s.id) }).toEqual({ status: 200, skills: ['snapshot'] });
});

test('the JSON-RPC endpoint refuses a request without a token', async () => {
  const res = await fetch(`${running.base}/a2a/jsonrpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBe(401);
});

test('the REST endpoint refuses a wrong token', async () => {
  const res = await fetch(`${running.base}/a2a/rest/tasks/x`, { headers: { authorization: `Bearer ${'z'.repeat(32)}` } });
  expect(res.status).toBe(401);
});

test('a snapshot file is not served without a token', async () => {
  const res = await fetch(`${running.base}/files/snapshots/00000000-0000-4000-8000-000000000000`);
  expect(res.status).toBe(401);
});

test('an unknown snapshot id is 404 with a token', async () => {
  const res = await fetch(`${running.base}/files/snapshots/00000000-0000-4000-8000-000000000000`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect(res.status).toBe(404);
});

test('an unknown skill is rejected, with no artifact', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'drop_tables' }, { pollMs: 20 });
  expect(result).toEqual({ state: 'TASK_STATE_REJECTED', data: [], files: [] });
});

test('a property of Object.prototype is not a skill', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'constructor' }, { pollMs: 20 });
  expect(result).toEqual({ state: 'TASK_STATE_REJECTED', data: [], files: [] });
});

test('the snapshot skill completes with one file whose bytes match its checksum', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const bytes = await downloadFile(result.files[0].url, TOKEN);
  expect({ state: result.state, files: result.files.length, sha256: result.files[0].sha256, size: result.files[0].bytes })
    .toEqual({ state: 'TASK_STATE_COMPLETED', files: 1, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
});

test('the downloaded snapshot holds the source rows', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const path = join(running.stateDir, 'downloaded.db');
  writeFileSync(path, gunzipSync(await downloadFile(result.files[0].url, TOKEN)));
  const snap = new Database(path, { readonly: true });
  expect(snap.prepare('SELECT slug, name FROM pubs').all()).toEqual([{ slug: 'p', name: 'Pub' }]);
});

test('a download with a wrong token fails loudly', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await expect(downloadFile(result.files[0].url, 'z'.repeat(32)))
    .rejects.toThrow('data-agent: download failed with HTTP 401');
});

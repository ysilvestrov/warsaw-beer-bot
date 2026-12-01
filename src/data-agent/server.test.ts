import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { createDataAgentApp } from './server';

const TOKEN = 'k'.repeat(32);

let server: Server;
let base: string;

beforeEach(async () => {
  const db = openDb(':memory:');
  migrate(db);
  const app = createDataAgentApp({
    db, token: TOKEN, publicUrl: 'http://127.0.0.1:1', stateDir: mkdtempSync(join(tmpdir(), 'wbb-server-')),
    log: pino({ level: 'silent' }),
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

const SNAPSHOT_ID = '00000000-0000-4000-8000-000000000000';

test.each([
  ['GET', '/files/snapshots/%E0%A4%A'],
  ['GET', '/nope'],
  ['POST', '/a2a/jsonrpc'],
  ['GET', '/a2a/rest/tasks/x'],
  ['GET', `/files/snapshots/${SNAPSHOT_ID}`],
  ['DELETE', '/anything'],
])('%s %s without a token answers 401 and does not name the framework', async (method, path) => {
  const res = await fetch(`${base}${path}`, { method });
  expect({ status: res.status, body: await res.json(), poweredBy: res.headers.get('x-powered-by') })
    .toEqual({ status: 401, body: { error: 'unauthorized' }, poweredBy: null });
});

test('an unknown path with a valid token answers a fixed JSON 404', async () => {
  const res = await fetch(`${base}/nope`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect({ status: res.status, type: res.headers.get('content-type'), body: await res.json() })
    .toEqual({ status: 404, type: 'application/json; charset=utf-8', body: { error: 'not found' } });
});

test('a malformed percent-escape with a valid token answers a fixed JSON 400, not an error page', async () => {
  const res = await fetch(`${base}/files/snapshots/%E0%A4%A`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect({ status: res.status, type: res.headers.get('content-type'), body: await res.json() })
    .toEqual({ status: 400, type: 'application/json; charset=utf-8', body: { error: 'bad request' } });
});

test('health and the agent card stay public', async () => {
  const health = await fetch(`${base}/healthz`);
  const card = await fetch(`${base}/.well-known/agent-card.json`);
  expect({ health: health.status, card: card.status }).toEqual({ health: 200, card: 200 });
});

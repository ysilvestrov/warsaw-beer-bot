import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import type { DataAgentEnv } from './env';
import { startDataAgent } from './start';

const log = pino({ level: 'silent' });

function env(overrides: Partial<DataAgentEnv> = {}): DataAgentEnv {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-start-'));
  const dbPath = join(dir, 'bot.db');
  const db = openDb(dbPath);
  migrate(db);
  db.close();
  return {
    DATA_AGENT_TOKEN: 'k'.repeat(32), DATA_AGENT_PORT: 0, DATA_AGENT_PUBLIC_URL: 'http://127.0.0.1:1',
    DATA_AGENT_STATE_DIR: join(dir, 'state'), DATABASE_PATH: dbPath, LOG_LEVEL: 'info',
    DATA_AGENT_SEARCH_DAILY_LIMIT: 300, DATA_AGENT_SEARCH_PAUSE_MS: 500,
    DATA_AGENT_ADJUDICATE_RESERVE: 90, DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: 8, ...overrides,
  };
}

async function occupy(port = 0): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, port: (server.address() as AddressInfo).port };
}

const release = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

test('a free port starts the service and health answers', async () => {
  const agent = await startDataAgent(env(), log);
  const port = (agent.server.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  const body = await res.json();
  await agent.close();
  expect({ status: res.status, body }).toEqual({ status: 200, body: { ok: true } });
});

test('a port already in use rejects with EADDRINUSE', async () => {
  const taken = await occupy();
  const outcome = startDataAgent(env({ DATA_AGENT_PORT: taken.port }), log);
  await expect(outcome).rejects.toMatchObject({ code: 'EADDRINUSE' });
  await release(taken.server);
});

test('a missing database rejects and nothing listens', async () => {
  const free = await occupy();
  await release(free.server);
  const missing = join(mkdtempSync(join(tmpdir(), 'wbb-start-')), 'absent.db');
  await expect(startDataAgent(env({ DATABASE_PATH: missing, DATA_AGENT_PORT: free.port }), log))
    .rejects.toMatchObject({ code: 'SQLITE_CANTOPEN' });
  const again = await occupy(free.port);
  await release(again.server);
  expect(again.port).toBe(free.port);
});

test('close stops the listener', async () => {
  const agent = await startDataAgent(env(), log);
  const port = (agent.server.address() as AddressInfo).port;
  await agent.close();
  const again = await occupy(port);
  await release(again.server);
  expect(again.port).toBe(port);
});

test('crash leftovers in the snapshot directory are swept before the service listens', async () => {
  const e = env();
  const dir = join(e.DATA_AGENT_STATE_DIR, 'snapshots');
  mkdirSync(dir, { recursive: true });
  for (const name of ['a.db', 'b.db.tmp', 'c.db.gz.tmp', 'd.db.gz']) writeFileSync(join(dir, name), 'x');
  const agent = await startDataAgent(e, log);
  const left = readdirSync(dir);
  await agent.close();
  expect(left).toEqual(['d.db.gz']);
});

// The one pin of the production skill list (it grows with each skill a task adds).
test('the production skill list is adjudicate, closeout, search and snapshot', async () => {
  const agent = await startDataAgent(env(), log);
  const port = (agent.server.address() as AddressInfo).port;
  const card = await (await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)).json() as { skills: { id: string }[] };
  await agent.close();
  expect(card.skills.map((s) => s.id).sort()).toEqual(['adjudicate', 'closeout', 'search', 'snapshot']);
});

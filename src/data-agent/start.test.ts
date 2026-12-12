import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { Agent, fetch as undiciFetch } from 'undici';
import { createAlgoliaSearch } from '../sources/untappd/algolia';
import { openDb, type DB } from '../storage/db';
import { migrate } from '../storage/schema';
import { openReadOnlyDb } from './db';
import type { DataAgentEnv } from './env';
import { SHUTDOWN_GRACE_MS, startDataAgent, withTimeout, type SignalFetch } from './start';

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
    DATA_AGENT_ADJUDICATE_RESERVE: 90, DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: 8,
    DATA_AGENT_SNAPSHOT_REUSE_SECONDS: 300, ...overrides,
  };
}

async function occupy(port = 0): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, port: (server.address() as AddressInfo).port };
}

const release = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

test('a free port starts the service and health answers', async () => {
  const agent = await startDataAgent(env(), log, null, { now: () => 7000 });
  const port = (agent.server.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  const body = await res.json();
  await agent.close();
  expect({ status: res.status, body }).toEqual({ status: 200, body: { ok: true, revision: null, uptimeSeconds: 0 } });
});

test('the revision it is started with is what /healthz names', async () => {
  const agent = await startDataAgent(env(), log, 'abcdef0123456789abcdef0123456789abcdef01', { now: () => 0 });
  const port = (agent.server.address() as AddressInfo).port;
  const body = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  await agent.close();
  expect(body).toEqual({ ok: true, revision: 'abcdef0123456789abcdef0123456789abcdef01', uptimeSeconds: 0 });
});

test('the clock handed to startDataAgent is the uptime clock: started at 1000 ms, read at 1 235 000 ms is 1234 s', async () => {
  const ticks = [1000, 1_235_000];
  const agent = await startDataAgent(env(), log, null, { now: () => ticks.shift() ?? Number.NaN });
  const port = (agent.server.address() as AddressInfo).port;
  const body = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  await agent.close();
  expect(body).toEqual({ ok: true, revision: null, uptimeSeconds: 1234 });
});

test('a port already in use rejects with EADDRINUSE', async () => {
  const taken = await occupy();
  const outcome = startDataAgent(env({ DATA_AGENT_PORT: taken.port }), log, null);
  await expect(outcome).rejects.toMatchObject({ code: 'EADDRINUSE' });
  await release(taken.server);
});

test('a missing database rejects and nothing listens', async () => {
  const free = await occupy();
  await release(free.server);
  const missing = join(mkdtempSync(join(tmpdir(), 'wbb-start-')), 'absent.db');
  await expect(startDataAgent(env({ DATABASE_PATH: missing, DATA_AGENT_PORT: free.port }), log, null))
    .rejects.toMatchObject({ code: 'SQLITE_CANTOPEN' });
  const again = await occupy(free.port);
  await release(again.server);
  expect(again.port).toBe(free.port);
});

// AI review round 2, findings 5 and 9. The first open is the startup probe (closed at once), the
// second the long-lived handle: what happens to the database file right after that one is opened.
describe('the long-lived read handle and the file it opened', () => {
  const afterLongLivedOpen = (change: (path: string) => void) => {
    const held: DB[] = [];
    const openers = [
      (path: string) => openReadOnlyDb(path),
      (path: string) => { const db = openReadOnlyDb(path); held.push(db); change(path); return db; },
    ];
    return { held, openDb: (path: string) => (openers.shift() as (p: string) => DB)(path) };
  };

  test('a file renamed over bot.db just after the open: startup rejects naming it, the handle is closed, nothing listens', async () => {
    const free = await occupy();
    await release(free.server);
    const e = env({ DATA_AGENT_PORT: free.port });
    const seam = afterLongLivedOpen((path) => { copyFileSync(path, `${path}.restored`); renameSync(`${path}.restored`, path); });
    await expect(startDataAgent(e, log, null, { openDb: seam.openDb })).rejects.toThrow(
      `the database file ${e.DATABASE_PATH} was replaced while it was being opened (its dev/ino before and after the open differ); start the service again`);
    const again = await occupy(free.port);
    await release(again.server);
    expect({ open: seam.held.map((d) => d.open), port: again.port }).toEqual({ open: [false], port: free.port });
  });

  test('a file removed just after the open: startup rejects with ENOENT and the handle is closed', async () => {
    const seam = afterLongLivedOpen((path) => { rmSync(path); });
    await expect(startDataAgent(env(), log, null, { openDb: seam.openDb })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(seam.held.map((d) => d.open)).toEqual([false]);
  });
});

test('close stops the listener', async () => {
  const agent = await startDataAgent(env(), log, null);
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
  const agent = await startDataAgent(e, log, null);
  const left = readdirSync(dir);
  await agent.close();
  expect(left).toEqual(['d.db.gz']);
});

test('verdict files older than a week are swept before the service listens, younger ones stay', async () => {
  const e = env();
  const dir = join(e.DATA_AGENT_STATE_DIR, 'verdicts');
  mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  for (const name of ['old.json', 'old.json.tmp', 'new.json']) writeFileSync(join(dir, name), '{}');
  utimesSync(join(dir, 'old.json'), old, old);
  utimesSync(join(dir, 'old.json.tmp'), old, old);
  const agent = await startDataAgent(e, log, null);
  const left = readdirSync(dir);
  await agent.close();
  expect(left).toEqual(['new.json']);
});

// The one pin of the production skill list (it grows with each skill a task adds).
test('the production skill list is snapshot, search, adjudicate, closeout, apply, decide and run-start', async () => {
  const agent = await startDataAgent(env(), log, null);
  const port = (agent.server.address() as AddressInfo).port;
  const card = await (await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)).json() as { skills: { id: string }[] };
  await agent.close();
  expect(card.skills.map((s) => s.id)).toEqual(['snapshot', 'search', 'adjudicate', 'closeout', 'apply', 'decide', 'run-start']);
});

// Mode-based: assumes a non-root gate (root passes every W_OK check).
test('startup logs one line saying whether apply could write the database: true for a writable file, false for mode 0444', async () => {
  const startupLine = async (readOnly: boolean) => {
    const lines: string[] = [];
    const e = env();
    chmodSync(e.DATABASE_PATH, readOnly ? 0o444 : 0o644);
    const agent = await startDataAgent(e, pino({ level: 'info' }, { write: (l: string) => { lines.push(l); } }), null);
    await agent.close();
    return lines.map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === 'data-agent: apply write access')
      .map(({ level, applyWritable }) => ({ level, applyWritable }));
  };
  expect({ writable: await startupLine(false), readOnly: await startupLine(true) }).toEqual({
    writable: [{ level: 30, applyWritable: true }],
    readOnly: [{ level: 30, applyWritable: false }],
  });
});

// `apply` opens its writable handle per call, never at startup: a service without write access on
// the host starts as before (and `apply` refuses as db_not_writable).
test('a database file the service may only read (mode 0444) starts the service, and health answers', async () => {
  const e = env();
  chmodSync(e.DATABASE_PATH, 0o444);
  const agent = await startDataAgent(e, log, null, { now: () => 0 });
  const port = (agent.server.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  await agent.close();
  expect(res.status).toBe(200);
});

describe('the upstream fetch has a timeout', () => {
  // A TCP server that accepts every connection and never writes a byte (an HTTP server would
  // close a proxy's CONNECT it has no listener for); each test closes it.
  async function silent() {
    const sockets: Socket[] = [];
    const server = createServer((socket) => { sockets.push(socket); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const close = () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
  }

  test('a request that gets no answer is rejected with a TimeoutError', async () => {
    const stall = await silent();
    const outcome = await withTimeout(undiciFetch, 1)(`${stall.base}/1/indexes/beer/query`, { method: 'POST', body: '{}' })
      .catch((e: unknown) => (e as Error).name);
    await stall.close();
    expect(outcome).toBe('TimeoutError');
  });

  // A deadline that has already passed: what AbortSignal.timeout gives once its time is up, with
  // no timer behind it.
  const expired = () => AbortSignal.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

  test('the proxied attempt of the Algolia client gets the deadline too, and its TimeoutError reaches the caller', async () => {
    const proxy = await silent();
    const seen: string[] = [];
    const asked: number[] = [];
    // Direct requests (no dispatcher) answer 403 at once, as an IP ban would; the client then
    // retries through the proxy, with the real undici fetch and the proxy's dispatcher.
    const banned: SignalFetch = async (url, init) => {
      if (init?.dispatcher === undefined) { seen.push('direct'); return { ok: false, status: 403, text: async () => '', json: async () => ({}) }; }
      seen.push('proxy');
      return undiciFetch(url, init);
    };
    const search = createAlgoliaSearch({
      appId: 'APP', searchKey: 'key', proxyUrl: proxy.base, minGapMs: 0, endpointBase: proxy.base,
      fetchImpl: withTimeout(banned, 15_000, (ms) => { asked.push(ms); return expired(); }),
    });
    const outcome = await search.search('pinta').catch((e: unknown) => (e as Error).name);
    await proxy.close();
    expect({ outcome, seen, asked }).toEqual({ outcome: 'TimeoutError', seen: ['direct', 'proxy'], asked: [15_000, 15_000] });
  });

  test('a signal the caller passed still aborts the request, and the dispatcher passes through', async () => {
    const got: { aborted?: boolean; reason?: string; dispatcher?: unknown }[] = [];
    const recording: SignalFetch = async (_url, init) => {
      got.push({ aborted: init?.signal?.aborted, reason: (init?.signal?.reason as Error | undefined)?.name, dispatcher: init?.dispatcher });
      return { ok: true, status: 200, text: async () => '', json: async () => ({}) };
    };
    // A deadline that never fires and holds no timer.
    const pending = () => new AbortController().signal;
    const dispatcher = new Agent();
    const caller = new AbortController();
    caller.abort();
    await withTimeout(recording, 15_000, pending)('http://127.0.0.1:9/', { signal: caller.signal, dispatcher });
    await withTimeout(recording, 15_000, pending)('http://127.0.0.1:9/');
    await withTimeout(recording, 15_000, expired)('http://127.0.0.1:9/');
    await dispatcher.close();
    expect(got).toEqual([
      { aborted: true, reason: 'AbortError', dispatcher },
      { aborted: false, reason: undefined, dispatcher: undefined },
      { aborted: true, reason: 'TimeoutError', dispatcher: undefined },
    ]);
  });
});


describe('shutdown is bounded', () => {
  // The grace timer is the test's: `fire` runs what the service scheduled, `graces` records the
  // delays asked for and `cancelled` counts the cancellations.
  function timer() {
    const scheduled: (() => void)[] = [];
    const graces: number[] = [];
    const state = { cancelled: 0 };
    return {
      graces, state,
      schedule: (fn: () => void, ms: number) => { scheduled.push(fn); graces.push(ms); return () => { state.cancelled += 1; }; },
      fire: () => scheduled.forEach((fn) => fn()),
    };
  }
  const recordingOpen = () => {
    const opened: DB[] = [];
    return { opened, openDb: (path: string) => { const db = openReadOnlyDb(path); opened.push(db); return db; } };
  };
  // A request whose headers arrived and whose body never will: a connection that is in use.
  async function stuckClient(agent: { server: { address(): unknown; once(event: 'request', fn: () => void): unknown } }) {
    const port = (agent.server.address() as AddressInfo).port;
    const arrived = new Promise<void>((resolve) => agent.server.once('request', () => resolve()));
    const client = connect(port, '127.0.0.1');
    client.on('error', () => undefined);
    // Flowing, so that the server's FIN is read and the socket really closes.
    client.resume();
    client.write('POST /a2a/jsonrpc HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n');
    await arrived;
    return client;
  }
  const settled = (p: Promise<void>) => Promise.race([p.then(() => 'closed'), Promise.resolve('pending')]);

  test('a connection that never finishes holds close() until the grace timer fires, then close() resolves', async () => {
    const t = timer();
    const db = recordingOpen();
    const agent = await startDataAgent(env(), log, null, { schedule: t.schedule, openDb: db.openDb });
    const client = await stuckClient(agent);
    const gone = once(client, 'close');
    const closing = agent.close();
    // Several event-loop turns: a socket destroyed by close() would have reported by now.
    for (let turn = 0; turn < 3; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    const before = await settled(closing);
    const socketOpenBefore = !client.destroyed;
    const openBefore = db.opened.map((d) => d.open);
    t.fire();
    await closing;
    await gone;
    expect({ before, socketOpenBefore, openBefore, socketOpenAfter: !client.destroyed, openAfter: db.opened.map((d) => d.open), graces: t.graces, cancelled: t.state.cancelled })
      .toEqual({ before: 'pending', socketOpenBefore: true, openBefore: [false, true], socketOpenAfter: false, openAfter: [false, false], graces: [SHUTDOWN_GRACE_MS], cancelled: 1 });
  });

  test('with no open connection close() resolves without the timer firing, and the timer is cancelled', async () => {
    const t = timer();
    const db = recordingOpen();
    const agent = await startDataAgent(env(), log, null, { schedule: t.schedule, openDb: db.openDb });
    await agent.close();
    expect({ openAfter: db.opened.map((d) => d.open), graces: t.graces, cancelled: t.state.cancelled })
      .toEqual({ openAfter: [false, false], graces: [SHUTDOWN_GRACE_MS], cancelled: 1 });
  });

  test('a second close joins the shutdown under way and resolves with it', async () => {
    const t = timer();
    const agent = await startDataAgent(env(), log, null, { schedule: t.schedule });
    const first = agent.close();
    const second = agent.close();
    await Promise.all([first, second]);
    expect({ same: first === second, graces: t.graces }).toEqual({ same: true, graces: [SHUTDOWN_GRACE_MS] });
  });
});

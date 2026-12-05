import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import pino from 'pino';
import { z } from 'zod';
import { openReadOnlyDb } from '../../src/data-agent/db';
import { createDataAgentApp } from '../../src/data-agent/server';
import { startDataAgent } from '../../src/data-agent/start';
import { adjudicateSkill, type AdjudicateInput } from '../../src/data-agent/skills/adjudicate-skill';
import type { SkillDef } from '../../src/data-agent/skills/registry';
import { searchSkill, type SearchInput } from '../../src/data-agent/skills/search-skill';
import { snapshotSkill, type OpenWrite } from '../../src/data-agent/skills/snapshot-skill';
import { createSearchBudget } from '../../src/data-agent/search-budget';
import { createUntappdGate } from '../../src/data-agent/untappd-gate';
import { createVerdictStore } from '../../src/data-agent/verdict-store';
import { CANARY_QUERY } from '../../src/jobs/enrich-orphans';
import type { HydratedBeer, SearchResult } from '../../src/sources/untappd/search';
import { openDb } from '../../src/storage/db';
import { recordEnrichFailure, setEnrichFailureReview } from '../../src/storage/enrich_failures';
import { seedBeer } from '../../src/storage/seed-beer.testing';
import { migrate } from '../../src/storage/schema';
import { createDataAgentClient, downloadFile, mayCarryToken, readServiceRevision, runSkill } from './client';
import { remoteSearchFor } from './remote-search';

const TOKEN = 'k'.repeat(32);

// Test-only skills, handed in through the same `skills` parameter start.ts uses.
const refuser: SkillDef<Record<string, never>> = {
  id: 'refuser', input: z.strictObject({}), maxConcurrent: 1,
  run: async () => ({ kind: 'refused', reason: 'budget_exhausted' }),
};
const thrower: SkillDef<Record<string, never>> = {
  id: 'thrower', input: z.strictObject({}), maxConcurrent: 1,
  run: async () => { throw new Error('secret path /var/lib/x'); },
};

async function start(opts: {
  stateDir?: string; publicUrl?: string;
  extraSkills?: (SkillDef<Record<string, never>> | SkillDef<SearchInput> | SkillDef<AdjudicateInput>)[];
  openWrite?: OpenWrite;
} = {}) {
  // A file source, as in production: every snapshot opens its own read-only connection to it.
  const dbPath = join(mkdtempSync(join(tmpdir(), 'wbb-agent-src-')), 'bot.db');
  const db = openDb(dbPath);
  migrate(db);
  db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  db.close();
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), 'wbb-agent-'));
  // The public URL must name the real port, so listen first on a bare server to learn it.
  const probe = (await import('node:net')).createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const publicUrl = opts.publicUrl ?? base;
  const app = createDataAgentApp({
    token: TOKEN, publicUrl, stateDir, log: pino({ level: 'silent' }), revision: null, now: () => 0,
    skills: [
      snapshotSkill({ openSource: () => openReadOnlyDb(dbPath), stateDir, publicUrl, openWrite: opts.openWrite }),
      ...(opts.extraSkills ?? []),
    ],
  });
  const server = app.listen(port, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return { base, stateDir, server, dbPath };
}

let running: Awaited<ReturnType<typeof start>>;
beforeEach(async () => { running = await start(); });
afterEach(async () => { await closeServer(running.server); });

const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

// A stand-in for some other origin: it records the authorization header of every request it gets.
async function foreignOrigin() {
  const seen: (string | undefined)[] = [];
  const stats = { requests: 0 };
  const server = createHttpServer((req, res) => { stats.requests += 1; seen.push(req.headers.authorization); res.end('{}'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, server, get requests() { return stats.requests; }, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('health answers without a token', async () => {
  const res = await fetch(`${running.base}/healthz`);
  expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { ok: true, revision: null, uptimeSeconds: 0 } });
});

describe('readServiceRevision', () => {
  const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
  /** A service whose /healthz answers `status` and `body`, recording every request's authorization header. */
  async function healthz(status: number, body: string) {
    const seen: { path?: string; authorization?: string }[] = [];
    const server = createHttpServer((req, res) => {
      seen.push({ path: req.url, authorization: req.headers.authorization });
      res.statusCode = status;
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { seen, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  test('reads the revision from the real service, with no authorization header and no token needed', async () => {
    const agent = await healthz(200, JSON.stringify({ ok: true, revision: SHA, uptimeSeconds: 1234 }));
    const revision = await readServiceRevision(agent.base);
    await closeServer(agent.server);
    expect({ revision, seen: agent.seen }).toEqual({ revision: { revision: SHA, uptimeSeconds: 1234 }, seen: [{ path: '/healthz', authorization: undefined }] });
  });

  test('the real service with no revision read at start answers revision null', async () => {
    expect(await readServiceRevision(running.base)).toEqual({ revision: null, uptimeSeconds: 0 });
  });

  test.each([
    ['an explicit null', '{"ok":true,"revision":null}'],
    ['a service older than this field', '{"ok":true}'],
    ['a 39-character string', JSON.stringify({ ok: true, revision: SHA.slice(0, 39) })],
    ['an upper-case sha', JSON.stringify({ ok: true, revision: SHA.toUpperCase() })],
    ['a number', '{"ok":true,"revision":12}'],
  ])('%s is revision null, never a guess', async (_label, body) => {
    const agent = await healthz(200, body);
    const revision = await readServiceRevision(agent.base);
    await closeServer(agent.server);
    expect(revision).toEqual({ revision: null, uptimeSeconds: null });
  });

  test.each([
    ['a body that is not an object', '"abc"'],
    ['a null body', 'null'],
    ['ok:false with an otherwise perfect body', JSON.stringify({ ok: false, revision: SHA, uptimeSeconds: 1200 })],
    ['no ok field with an otherwise perfect body', JSON.stringify({ revision: SHA, uptimeSeconds: 1200 })],
    ['ok as the string "true"', JSON.stringify({ ok: 'true', revision: SHA, uptimeSeconds: 1200 })],
  ])('%s is no revision with the ok:true line', async (_label, body) => {
    const agent = await healthz(200, body);
    const revision = await readServiceRevision(agent.base);
    await closeServer(agent.server);
    expect(revision).toEqual({ revision: null, uptimeSeconds: null, problem: 'data-agent: /healthz did not answer ok:true' });
  });

  test.each([
    ['a whole number', '{"ok":true,"uptimeSeconds":1200}', 1200],
    ['a fraction (passed on; the command refuses it)', '{"ok":true,"uptimeSeconds":1.5}', 1.5],
    ['a negative number (passed on; the command refuses it)', '{"ok":true,"uptimeSeconds":-1}', -1],
    ['a string', '{"ok":true,"uptimeSeconds":"1200"}', null],
    ['absent', '{"ok":true}', null],
    ['null', '{"ok":true,"uptimeSeconds":null}', null],
  ])('uptimeSeconds as %s is read as %j', async (_label, body, expected) => {
    const agent = await healthz(200, body);
    const read = await readServiceRevision(agent.base);
    await closeServer(agent.server);
    expect(read.uptimeSeconds).toBe(expected);
  });

  test('an HTTP error status rejects', async () => {
    const agent = await healthz(502, '{}');
    const outcome = readServiceRevision(agent.base);
    await expect(outcome).rejects.toThrow('data-agent: /healthz answered HTTP 502');
    await closeServer(agent.server);
  });

  test('a body that is not JSON rejects', async () => {
    const agent = await healthz(200, '<html>');
    const outcome = readServiceRevision(agent.base);
    await expect(outcome).rejects.toThrow(SyntaxError);
    await closeServer(agent.server);
  });

  test('a redirect is not followed', async () => {
    const target = await healthz(200, JSON.stringify({ ok: true, revision: SHA }));
    const redirecting = createHttpServer((_req, res) => { res.statusCode = 302; res.setHeader('location', `${target.base}/healthz`); res.end(); });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    const outcome = readServiceRevision(`http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`);
    await expect(outcome).rejects.toMatchObject({ name: 'TypeError', message: 'fetch failed', cause: { message: 'unexpected redirect' } });
    await closeServer(redirecting);
    await closeServer(target.server);
    expect(target.seen).toEqual([]);
  });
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
  expect(result).toEqual({ state: 'TASK_STATE_REJECTED', message: 'unknown skill', data: [], files: [] });
});

test('a property of Object.prototype is not a skill', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'constructor' }, { pollMs: 20 });
  expect(result).toEqual({ state: 'TASK_STATE_REJECTED', message: 'unknown skill', data: [], files: [] });
});

test('the snapshot skill completes with one file whose bytes match its checksum', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const bytes = await downloadFile(running.base, result.files[0].url, TOKEN);
  expect({ state: result.state, files: result.files.length, sha256: result.files[0].sha256, size: result.files[0].bytes })
    .toEqual({ state: 'TASK_STATE_COMPLETED', files: 1, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
});

test('the downloaded snapshot holds the source rows', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const path = join(running.stateDir, 'downloaded.db');
  writeFileSync(path, gunzipSync(await downloadFile(running.base, result.files[0].url, TOKEN)));
  const snap = new Database(path, { readonly: true });
  expect(snap.prepare('SELECT slug, name FROM pubs').all()).toEqual([{ slug: 'p', name: 'Pub' }]);
});

test('a download with a wrong token fails loudly', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await expect(downloadFile(running.base, result.files[0].url, 'z'.repeat(32)))
    .rejects.toThrow('data-agent: download failed with HTTP 401');
});

test('a failed skill reports a fixed text, not the error behind it', async () => {
  const notADir = join(running.stateDir, 'a-file');
  writeFileSync(notADir, '');
  const broken = await start({ stateDir: notADir });
  const result = await runSkill(broken.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await closeServer(broken.server);
  expect(result).toEqual({ state: 'TASK_STATE_FAILED', message: 'skill failed: snapshot', data: [], files: [] });
});

test('a refusing skill reports the refusal reason', async () => {
  const agent = await start({ extraSkills: [refuser] });
  const result = await runSkill(agent.base, TOKEN, { skill: 'refuser' }, { pollMs: 20 });
  await closeServer(agent.server);
  expect(result).toEqual({
    state: 'TASK_STATE_REJECTED', data: [], files: [], message: 'refused: budget_exhausted', refusal: 'budget_exhausted',
  });
});

test('input a skill schema refuses is reported as invalid_input', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot', extra: 1 }, { pollMs: 20 });
  expect(result).toEqual({
    state: 'TASK_STATE_REJECTED', data: [], files: [], message: 'refused: invalid_input', refusal: 'invalid_input',
  });
});

test('a throwing skill reports its fixed failure text and no refusal', async () => {
  const agent = await start({ extraSkills: [thrower] });
  const result = await runSkill(agent.base, TOKEN, { skill: 'thrower' }, { pollMs: 20 });
  await closeServer(agent.server);
  expect(result).toEqual({ state: 'TASK_STATE_FAILED', message: 'skill failed: thrower', data: [], files: [] });
});

describe('remote search through the real server', () => {
  const RESULTS: SearchResult[] = [
    { bid: 101, beer_name: 'Atak Chmielu', brewery_name: 'Pinta', style: 'IPA - American', abv: 6.1, global_rating: 3.8,
      brewery_alias: ['Browar Pinta'], alias_alt: ['Atak'], rating_count: 12 },
    { bid: 102, beer_name: 'Pierwsza Pomoc', brewery_name: 'Pinta', style: null, abv: null, global_rating: null },
  ];
  const BEER: HydratedBeer = { ...RESULTS[0], beer_slug: 'pinta-atak-chmielu', brewery_alias: ['Browar Pinta'] };

  // The upstream is a fake: no test reaches Untappd. The gate reads the shared circuit from the
  // test's own database through a read-only handle, as in production.
  async function withSearch(limit: number, opts: { onBudget?: (remaining: { search: number; adjudicate: number }) => void } = {}) {
    const upstream = {
      search: async () => RESULTS,
      hydrateByBid: async () => new Map<number, HydratedBeer | null>([[101, BEER], [102, null]]),
    };
    const gate = createUntappdGate({
      upstream, db: openReadOnlyDb(running.dbPath), pauseMs: 0,
      budget: createSearchBudget(mkdtempSync(join(tmpdir(), 'wbb-agent-budget-')), { daily: limit, adjudicateReserve: 0 }),
    });
    const agent = await start({ extraSkills: [searchSkill({ gate })] });
    return { agent, remote: remoteSearchFor(agent.base, TOKEN, { pollMs: 20, ...opts }) };
  }

  test('search and hydrate return what the upstream gave', async () => {
    const { agent, remote } = await withSearch(10);
    const results = await remote.search('pinta');
    const map = await remote.hydrateByBid([101, 102, 103]);
    await closeServer(agent.server);
    expect({ results, map }).toEqual({ results: RESULTS, map: new Map<number, HydratedBeer | null>([[101, BEER], [102, null]]) });
  });

  // replay:issue's last-slot guard reads the budget only through this hook: if remoteSearchFor dropped
  // the option, the guard would silently never fire.
  test('remoteSearchFor passes onBudget through: each answer reports the budget left', async () => {
    const seen: { search: number; adjudicate: number }[] = [];
    const { agent, remote } = await withSearch(10, { onBudget: (remaining) => { seen.push(remaining); } });
    await remote.search('pinta');
    await remote.hydrateByBid([101]);
    await closeServer(agent.server);
    expect(seen).toEqual([{ search: 9, adjudicate: 9 }, { search: 8, adjudicate: 8 }]);
  });

  test('a spent budget reaches the client as the refusal error', async () => {
    const { agent, remote } = await withSearch(1);
    await remote.search('pinta');
    const second = remote.search('pinta').catch((e: unknown) => e);
    const error = await second;
    await closeServer(agent.server);
    expect(error).toEqual(new Error('data-agent: search refused: budget_exhausted'));
  });
});

test('adjudicate through the real server returns a UUID verdict id whose file is in the state directory', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'wbb-agent-'));
  // The source database must hold the issue's row before the read-only handles open on it.
  const dbPath = join(mkdtempSync(join(tmpdir(), 'wbb-agent-adj-')), 'bot.db');
  const writer = openDb(dbPath);
  migrate(writer);
  const beerId = seedBeer(writer, {
    untappd_id: null, name: 'Still unknown', brewery: 'Mad Brew', style: null, abv: null,
    rating_global: null, normalized_name: 'still unknown', normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(writer, {
    beer_id: beerId, brewery: 'Mad Brew', name: 'Still unknown', search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-11-30T08:00:00Z',
  });
  expect(setEnrichFailureReview(writer, beerId, 'matcher_bug', 'note', '2026-11-30T08:01:00Z', 697)).toBe('written');
  writer.close();
  const db = openReadOnlyDb(dbPath);
  // A fake upstream: the canary finds one beer, everything else finds nothing.
  const canaryHit: SearchResult = { bid: 4473, beer_name: 'Guinness Draught', brewery_name: 'Guinness', style: null, abv: 4.2, global_rating: 3.6 };
  const upstream = {
    search: async (q: string) => (q === CANARY_QUERY ? [canaryHit] : []),
    hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
  };
  const gate = createUntappdGate({
    upstream, db, pauseMs: 0,
    budget: createSearchBudget(mkdtempSync(join(tmpdir(), 'wbb-agent-budget-')), { daily: 100, adjudicateReserve: 0 }),
  });
  const skill = adjudicateSkill({
    db, gate, store: createVerdictStore(stateDir), log: pino({ level: 'silent' }), sleep: async () => {}, callsPerRow: 8, codeRevision: null,
    applyWritable: () => false,
  });
  const agent = await start({ stateDir, extraSkills: [skill] });
  const result = await runSkill(agent.base, TOKEN, { skill: 'adjudicate', issue: 697 }, { pollMs: 20 });
  await closeServer(agent.server);
  const value = result.data[0] as { verdictId: string; tally: Record<string, number> };
  expect({
    state: result.state, data: result.data.length, files: result.files,
    uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.verdictId),
    tally: value.tally,
    onDisk: existsSync(join(stateDir, 'verdicts', `${value.verdictId}.json`)),
  }).toEqual({
    state: 'TASK_STATE_COMPLETED', data: 1, files: [], uuid: true,
    tally: { rescued: 0, unrescued: 1, inconclusive: 0, already_marked: 0 }, onDisk: true,
  });
});

test('the token is not sent to a transport on another origin than the agent', async () => {
  const other = await foreignOrigin();
  const lying = await start({ publicUrl: other.base });
  const outcome = runSkill(lying.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await expect(outcome).rejects.toThrow(`data-agent: refusing to send the token to ${other.base}`);
  await closeServer(lying.server);
  await closeServer(other.server);
  expect(other.seen).toEqual([]);
});

test('a file on another origin is not downloaded with the token', async () => {
  const other = await foreignOrigin();
  const outcome = downloadFile(running.base, `${other.base}/files/snapshots/x`, TOKEN);
  await expect(outcome).rejects.toThrow(`data-agent: refusing to send the token to ${other.base}`);
  await closeServer(other.server);
  expect(other.seen).toEqual([]);
});

// No server listens on agent.example: the refusal comes before any connection is attempted.
test('the token is not sent over plain HTTP to a host that is not loopback', async () => {
  const outcome = downloadFile('http://agent.example', 'http://agent.example/files/snapshots/x', TOKEN);
  await expect(outcome).rejects.toThrow('data-agent: refusing to send the token over plain HTTP to http://agent.example');
  await expect(downloadFile('http://agent.example', 'http://agent.example/files/snapshots/x', TOKEN)).rejects.not.toThrow(TOKEN);
});

test.each([
  ['https://agent.example', true],
  ['https://agent.example:8443', true],
  ['http://127.0.0.1:3100', true],
  ['http://[::1]:3100', true],
  ['http://localhost:3100', true],
  ['http://agent.example', false],
  ['http://10.0.0.5:3100', false],
  ['http://localhost.agent.example', false],
])('the origin %s may carry the token: %s', (origin, allowed) => {
  expect(mayCarryToken(origin)).toBe(allowed);
});

test('a redirect from the agent to another origin is refused and never followed', async () => {
  const other = await foreignOrigin();
  const redirecting = createHttpServer((_req, res) => { res.writeHead(302, { location: `${other.base}/stolen` }).end(); });
  await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
  const agentBase = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;
  const outcome = downloadFile(agentBase, `${agentBase}/files/snapshots/x`, TOKEN);
  await expect(outcome).rejects.toThrow('fetch failed');
  await closeServer(redirecting);
  await closeServer(other.server);
  expect(other.seen).toEqual([]);
});

test('a card endpoint that redirects is refused and the redirect destination is never requested', async () => {
  const other = await foreignOrigin();
  const redirecting = createHttpServer((_req, res) => { res.writeHead(302, { location: `${other.base}/.well-known/agent-card.json` }).end(); });
  await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
  const agentBase = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;
  const outcome = runSkill(agentBase, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await expect(outcome).rejects.toThrow('fetch failed');
  await closeServer(redirecting);
  await closeServer(other.server);
  expect(other.requests).toBe(0);
});

test('the card request carries no authorization header while the RPC requests do', async () => {
  const seen: { path: string | undefined; authorization: string | undefined }[] = [];
  let target = '';
  const proxy = createHttpServer((req, res) => {
    seen.push({ path: req.url, authorization: req.headers.authorization });
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void fetch(`${target}${req.url}`, {
        method: req.method, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
        headers: Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => typeof v === 'string' && !['host', 'connection', 'content-length'].includes(k))) as Record<string, string>,
      }).then(async (up) => { res.writeHead(up.status, { 'content-type': 'application/json' }).end(Buffer.from(await up.arrayBuffer())); });
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyBase = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const agent = await start({ publicUrl: proxyBase });
  target = agent.base;
  const result = await runSkill(proxyBase, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await closeServer(proxy);
  await closeServer(agent.server);
  expect({ state: result.state, card: seen.filter((r) => r.path === '/.well-known/agent-card.json'), rpcAuthorized: seen.filter((r) => r.path !== '/.well-known/agent-card.json').every((r) => r.authorization === `Bearer ${TOKEN}`) })
    .toEqual({ state: 'TASK_STATE_COMPLETED', card: [{ path: '/.well-known/agent-card.json', authorization: undefined }], rpcAuthorized: true });
});

test('a card endpoint that never answers fails at the deadline instead of hanging', async () => {
  const silent = createHttpServer(() => undefined);
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const agentBase = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
  const outcome = runSkill(agentBase, TOKEN, { skill: 'snapshot' }, { pollMs: 20, timeoutMs: 200 });
  await expect(outcome).rejects.toThrow('The operation was aborted due to timeout');
  silent.closeAllConnections();
  await closeServer(silent);
});

test('a snapshot is served when the state directory sits under a dot-directory', async () => {
  const hidden = join(mkdtempSync(join(tmpdir(), 'wbb-agent-')), '.hidden', 'state');
  mkdirSync(hidden, { recursive: true });
  const agent = await start({ stateDir: hidden });
  const result = await runSkill(agent.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const bytes = await downloadFile(agent.base, result.files[0].url, TOKEN);
  await closeServer(agent.server);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(result.files[0].sha256);
});

test('a served snapshot carries the gzip type and its declared length', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const res = await fetch(result.files[0].url, { headers: { authorization: `Bearer ${TOKEN}` } });
  await res.arrayBuffer();
  expect({ type: res.headers.get('content-type'), length: res.headers.get('content-length') })
    .toEqual({ type: 'application/gzip', length: String(result.files[0].bytes) });
});

test('a snapshot that cannot be read answers 500 with a fixed JSON body', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const id = result.files[0].url.split('/').at(-1);
  const onDisk = join(running.stateDir, 'snapshots', `${id}.db.gz`);
  // A regular file still resolves, but opening it fails (EACCES).
  chmodSync(onDisk, 0o000);
  const res = await fetch(result.files[0].url, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect({ status: res.status, type: res.headers.get('content-type'), body: await res.json() })
    .toEqual({ status: 500, type: 'application/json; charset=utf-8', body: { error: 'read failed' } });
});

test('a directory under a snapshot name is not served: 404', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const id = result.files[0].url.split('/').at(-1);
  const onDisk = join(running.stateDir, 'snapshots', `${id}.db.gz`);
  unlinkSync(onDisk);
  mkdirSync(onDisk);
  const res = await fetch(result.files[0].url, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect({ status: res.status, body: await res.json() }).toEqual({ status: 404, body: { error: 'not found' } });
});

// A gzip destination that holds the first chunk until the test releases it, so a build stays in
// progress for exactly as long as the test needs; `reached` settles once the build got that far.
function heldWrite() {
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  let arrive = () => {};
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const openWrite: OpenWrite = (path) => {
    const real = createWriteStream(path);
    return new Writable({
      write(chunk: Buffer, _encoding, callback) {
        arrive();
        void released.then(() => real.write(chunk, callback));
      },
      final(callback) { real.end(callback); },
    });
  };
  return { openWrite, reached, release };
}

test('a second snapshot during a build is refused as busy, health answers meanwhile, and the first completes', async () => {
  const held = heldWrite();
  const agent = await start({ openWrite: held.openWrite });
  const first = runSkill(agent.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await held.reached;
  const second = await runSkill(agent.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const health = await fetch(`${agent.base}/healthz`);
  held.release();
  const done = await first;
  await closeServer(agent.server);
  expect({
    second, health: { status: health.status, body: await health.json() }, first: done.state, files: done.files.length,
  }).toEqual({
    second: { state: 'TASK_STATE_REJECTED', message: 'refused: busy', refusal: 'busy', data: [], files: [] },
    health: { status: 200, body: { ok: true, revision: null, uptimeSeconds: 0 } },
    first: 'TASK_STATE_COMPLETED',
    files: 1,
  });
});

test('a completed snapshot names its schema head and the row counts of its tables', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const path = join(running.stateDir, 'downloaded.db');
  writeFileSync(path, gunzipSync(await downloadFile(running.base, result.files[0].url, TOKEN)));
  const snap = new Database(path, { readonly: true });
  const head = (snap.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
  expect({ schemaVersion: result.files[0].schemaVersion, pubs: result.files[0].tables?.pubs })
    .toEqual({ schemaVersion: head, pubs: 1 });
});

test('the production service opens its own source connection per snapshot, so two in a row both complete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-agent-prod-'));
  const dbPath = join(dir, 'bot.db');
  const writer = openDb(dbPath);
  migrate(writer);
  writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  writer.close();
  // The public URL must name the real port for the client's origin pin: learn a free one first.
  const probe = (await import('node:net')).createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const agent = await startDataAgent({
    DATA_AGENT_TOKEN: TOKEN, DATA_AGENT_PORT: port, DATA_AGENT_PUBLIC_URL: base,
    DATA_AGENT_STATE_DIR: join(dir, 'state'), DATABASE_PATH: dbPath, LOG_LEVEL: 'info',
    DATA_AGENT_SEARCH_DAILY_LIMIT: 300, DATA_AGENT_SEARCH_PAUSE_MS: 500,
    DATA_AGENT_ADJUDICATE_RESERVE: 90, DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: 8, DATA_AGENT_SNAPSHOT_REUSE_SECONDS: 300,
  }, pino({ level: 'silent' }), null);
  const first = await runSkill(base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const second = await runSkill(base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await agent.close();
  // The second call falls inside the reuse window the env carries: same file, nothing rebuilt.
  expect([first, second].map((r) => ({ state: r.state, pubs: r.files[0]?.tables?.pubs, reused: r.files[0]?.reused })))
    .toEqual([{ state: 'TASK_STATE_COMPLETED', pubs: 1, reused: false }, { state: 'TASK_STATE_COMPLETED', pubs: 1, reused: true }]);
  expect(second.files[0].url).toBe(first.files[0].url);
});

test('the production service names the revision it was started with in /healthz and in closeout and adjudicate answers', async () => {
  const REV = 'abcdef0123456789abcdef0123456789abcdef01';
  const dir = mkdtempSync(join(tmpdir(), 'wbb-agent-prod-'));
  const dbPath = join(dir, 'bot.db');
  const writer = openDb(dbPath);
  migrate(writer);
  writer.close();
  const probe = (await import('node:net')).createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const agent = await startDataAgent({
    DATA_AGENT_TOKEN: TOKEN, DATA_AGENT_PORT: port, DATA_AGENT_PUBLIC_URL: base,
    DATA_AGENT_STATE_DIR: join(dir, 'state'), DATABASE_PATH: dbPath, LOG_LEVEL: 'info',
    DATA_AGENT_SEARCH_DAILY_LIMIT: 300, DATA_AGENT_SEARCH_PAUSE_MS: 500,
    DATA_AGENT_ADJUDICATE_RESERVE: 90, DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: 8, DATA_AGENT_SNAPSHOT_REUSE_SECONDS: 300,
  }, pino({ level: 'silent' }), REV, { now: () => 0 });
  const health = await (await fetch(`${base}/healthz`)).json();
  const closeout = await runSkill(base, TOKEN, { skill: 'closeout', issue: 5 }, { pollMs: 20 });
  // An issue with no rows is answered before any gate call, so no network is touched.
  const adjudicate = await runSkill(base, TOKEN, { skill: 'adjudicate', issue: 5 }, { pollMs: 20 });
  await agent.close();
  expect({
    health,
    closeout: (closeout.data[0] as { codeRevision: unknown }).codeRevision,
    adjudicate: (adjudicate.data[0] as { codeRevision: unknown }).codeRevision,
  }).toEqual({ health: { ok: true, revision: REV, uptimeSeconds: 0 }, closeout: REV, adjudicate: REV });
});

describe('one SDK client per DataAgentClient', () => {
  // An agent behind a front that counts agent-card requests; the first `failCards` of them
  // answer 503, as a tunnel that is not up yet would.
  async function counted(opts: { failCards?: number; extraSkills?: SkillDef<SearchInput>[] } = {}) {
    const probe = (await import('node:net')).createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const base = `http://127.0.0.1:${port}`;
    const app = createDataAgentApp({
      token: TOKEN, publicUrl: base, stateDir: mkdtempSync(join(tmpdir(), 'wbb-agent-')), log: pino({ level: 'silent' }), revision: null,
      skills: [refuser, ...(opts.extraSkills ?? [])],
    });
    const seen = { cards: 0 };
    const server = createHttpServer((req, res) => {
      if (req.url === '/.well-known/agent-card.json') {
        seen.cards += 1;
        if (seen.cards <= (opts.failCards ?? 0)) { res.writeHead(503).end(); return; }
      }
      app(req, res);
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    return { base, server, seen };
  }

  test('two calls on one client read the agent card once', async () => {
    const agent = await counted();
    const client = createDataAgentClient(agent.base, TOKEN);
    const first = await client.runSkill({ skill: 'refuser' }, { pollMs: 20 });
    const second = await client.runSkill({ skill: 'refuser' }, { pollMs: 20 });
    await closeServer(agent.server);
    expect({ cards: agent.seen.cards, refusals: [first.refusal, second.refusal] })
      .toEqual({ cards: 1, refusals: ['budget_exhausted', 'budget_exhausted'] });
  });

  test('a card that could not be read is not remembered: the next call reads it again', async () => {
    const agent = await counted({ failCards: 1 });
    const client = createDataAgentClient(agent.base, TOKEN);
    const first = await client.runSkill({ skill: 'refuser' }, { pollMs: 20 }).then(() => 'resolved', () => 'rejected');
    const second = await client.runSkill({ skill: 'refuser' }, { pollMs: 20 });
    const third = await client.runSkill({ skill: 'refuser' }, { pollMs: 20 });
    await closeServer(agent.server);
    expect({ first, second: second.refusal, third: third.refusal, cards: agent.seen.cards })
      .toEqual({ first: 'rejected', second: 'budget_exhausted', third: 'budget_exhausted', cards: 2 });
  });

  test('downloadFile on the client keeps the origin pin', async () => {
    const other = await foreignOrigin();
    const outcome = createDataAgentClient(running.base, TOKEN).downloadFile(`${other.base}/files/snapshots/x`);
    await expect(outcome).rejects.toThrow(`data-agent: refusing to send the token to ${other.base}`);
    await closeServer(other.server);
    expect(other.seen).toEqual([]);
  });

  test('a remote search reads the agent card once for all its calls', async () => {
    const upstream = {
      search: async () => [] as SearchResult[],
      hydrateByBid: async () => new Map<number, HydratedBeer | null>(),
    };
    const gate = createUntappdGate({
      upstream, db: openReadOnlyDb(running.dbPath), pauseMs: 0,
      budget: createSearchBudget(mkdtempSync(join(tmpdir(), 'wbb-agent-budget-')), { daily: 10, adjudicateReserve: 0 }),
    });
    const agent = await counted({ extraSkills: [searchSkill({ gate })] });
    const remote = remoteSearchFor(agent.base, TOKEN, { pollMs: 20 });
    const results = [await remote.search('a'), await remote.search('b')];
    const map = await remote.hydrateByBid([101]);
    await closeServer(agent.server);
    expect({ results, map, cards: agent.seen.cards }).toEqual({ results: [[], []], map: new Map(), cards: 1 });
  });
});

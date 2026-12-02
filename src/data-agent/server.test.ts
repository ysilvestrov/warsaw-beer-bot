import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Role, TaskState, type AgentCard, type Task } from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import pino from 'pino';
import { z } from 'zod';
import { createDataAgentApp, monotonicNow } from './server';
import type { SkillDef } from './skills/registry';

const TOKEN = 'k'.repeat(32);

let server: Server;
let base: string;

beforeEach(async () => {
  const app = createDataAgentApp({
    token: TOKEN, publicUrl: 'http://127.0.0.1:1', stateDir: mkdtempSync(join(tmpdir(), 'wbb-server-')),
    log: pino({ level: 'silent' }), skills: [], revision: null,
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

describe('/healthz names the code revision and the uptime, without a token', () => {
  const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
  /** `clock` is the monotonic milliseconds each call of `now` returns, in order; the first is the app's start. */
  async function healthOf(revision: string | null, clock: number[] = [5000, 5000]) {
    const ticks = [...clock];
    const app = createDataAgentApp({
      token: TOKEN, publicUrl: 'http://127.0.0.1:1', stateDir: mkdtempSync(join(tmpdir(), 'wbb-server-')),
      log: pino({ level: 'silent' }), skills: [], revision, now: () => ticks.shift() ?? Number.NaN,
    });
    const own = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => own.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${(own.address() as AddressInfo).port}/healthz`);
    const body = await res.json();
    await new Promise<void>((resolve) => { own.close(() => resolve()); });
    return { status: res.status, body, cacheControl: res.headers.get('cache-control') };
  }

  test('a known revision is in the body, uptime 0 right at the start', async () => {
    expect(await healthOf(SHA)).toEqual({ status: 200, body: { ok: true, revision: SHA, uptimeSeconds: 0 }, cacheControl: 'no-store' });
  });

  test('the answer is marked no-store, so no proxy replays a settled answer after a restart', async () => {
    expect((await healthOf(SHA)).cacheControl).toBe('no-store');
  });

  test('an unknown revision is an explicit null, not an absent field', async () => {
    expect(await healthOf(null)).toEqual({ status: 200, body: { ok: true, revision: null, uptimeSeconds: 0 }, cacheControl: 'no-store' });
  });

  test('uptime is whole seconds since the app was created: 1234.999 s floors to 1234', async () => {
    expect((await healthOf(null, [5000, 5000 + 1_234_999])).body).toEqual({ ok: true, revision: null, uptimeSeconds: 1234 });
  });

  test('999 ms after the start is still 0 and 1000 ms is 1', async () => {
    expect([(await healthOf(null, [0, 999])).body.uptimeSeconds, (await healthOf(null, [0, 1000])).body.uptimeSeconds]).toEqual([0, 1]);
  });
});

describe('the default uptime clock is monotonic', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test('a wall clock that jumps back ten seconds does not move monotonicNow backwards', () => {
    const wall = vi.spyOn(Date, 'now');
    wall.mockReturnValueOnce(1_000_000).mockReturnValue(990_000);
    const first = monotonicNow();
    const second = monotonicNow();
    expect(second - first).toBeGreaterThanOrEqual(0);
  });

  test('an app on the default clock reports uptime 0, not a negative number, after the wall clock jumps back', async () => {
    const wall = vi.spyOn(Date, 'now');
    wall.mockReturnValueOnce(1_000_000).mockReturnValue(990_000);
    const app = createDataAgentApp({
      token: TOKEN, publicUrl: 'http://127.0.0.1:1', stateDir: mkdtempSync(join(tmpdir(), 'wbb-server-')),
      log: pino({ level: 'silent' }), skills: [], revision: null,
    });
    const own = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => own.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${(own.address() as AddressInfo).port}/healthz`);
    const body = await res.json();
    await new Promise<void>((resolve) => { own.close(() => resolve()); });
    expect(body).toEqual({ ok: true, revision: null, uptimeSeconds: 0 });
  });
});

describe('the task store is bounded', () => {
  const refuser: SkillDef<Record<string, never>> = {
    id: 'refuser', input: z.strictObject({}), maxConcurrent: 1,
    run: async () => ({ kind: 'refused', reason: 'budget_exhausted' }),
  };

  test('after maxTasks + 1 refused calls the first task is unknown and the last is known', async () => {
    const app = createDataAgentApp({
      token: TOKEN, publicUrl: 'http://127.0.0.1:1', stateDir: mkdtempSync(join(tmpdir(), 'wbb-server-')),
      log: pino({ level: 'silent' }), skills: [refuser], revision: null, taskLimits: { ttlMs: 60_000, maxTasks: 2 },
    });
    const agent = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => agent.once('listening', resolve));
    const url = `http://127.0.0.1:${(agent.address() as AddressInfo).port}`;
    const authed: typeof fetch = (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${TOKEN}`);
      return fetch(input, { ...init, headers });
    };
    // The transport URL comes from the card; this app's card names a dead port, so the client is
    // built on the card with the real address substituted.
    const card = await (await fetch(`${url}/.well-known/agent-card.json`)).json() as AgentCard;
    card.supportedInterfaces = card.supportedInterfaces.map((i) => ({ ...i, url: i.url.replace('http://127.0.0.1:1', url) }));
    const client = await new ClientFactory({
      transports: [new JsonRpcTransportFactory({ fetchImpl: authed })], preferredTransports: ['JSONRPC'],
    }).createFromAgentCard(card);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const sent = await client.sendMessage({
        tenant: '', metadata: undefined, configuration: undefined,
        message: {
          messageId: `m${i}`, contextId: '', taskId: '', role: Role.ROLE_USER, metadata: undefined, extensions: [], referenceTaskIds: [],
          parts: [{ content: { $case: 'data', value: { skill: 'refuser' } }, metadata: undefined, filename: '', mediaType: 'application/json' }],
        },
      }) as Task;
      ids.push(sent.id);
    }
    const first = await client.getTask({ tenant: '', id: ids[0] }).catch((e: unknown) => (e as Error).name);
    const last = await client.getTask({ tenant: '', id: ids[2] });
    const health = await fetch(`${url}/healthz`);
    await new Promise<void>((resolve) => { agent.close(() => resolve()); });
    expect({ first, last: last.status?.state, health: health.status })
      .toEqual({ first: 'TaskNotFoundError', last: TaskState.TASK_STATE_REJECTED, health: 200 });
  });
});

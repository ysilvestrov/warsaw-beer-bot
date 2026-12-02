import { randomUUID } from 'node:crypto';
import { Role, TaskState, type SendMessageResult, type Task } from '@a2a-js/sdk';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, type Client } from '@a2a-js/sdk/client';
import { parseRefusal, REFUSAL_PREFIX, type RefusalReason } from '../../src/data-agent/skills/refusal';

/** A refusal this client knows, or `unknown`: a newer server refused with a reason this build lacks. */
export type ClientRefusal = RefusalReason | 'unknown';

export interface SkillFile {
  url: string;
  sha256: string;
  bytes: number;
  /** The snapshot's schema head, when the part's metadata carries a valid one (an integer >= 1). */
  schemaVersion?: number;
  /** Row count per table, when the metadata carries a valid map (table name -> integer >= 0). */
  tables?: Record<string, number>;
  /** Whether the server answered with a snapshot it had already built, when it said so. */
  reused?: boolean;
  /** When the snapshot's data was read (ISO-8601), when the server said so; older servers do not. */
  builtAt?: string;
}

export interface SkillResult {
  state: string;
  /** The text of the final status message, when it has one. */
  message?: string;
  data: unknown[];
  files: SkillFile[];
  /** Why the agent refused, when the task was rejected with a refusal text (not `unknown skill`). */
  refusal?: ClientRefusal;
}

const DEFAULT_POLL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** The bearer travels only over TLS, or over plain HTTP to this machine's own loopback. */
export function mayCarryToken(origin: string): boolean {
  const { protocol, hostname } = new URL(origin);
  return protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOSTS.has(hostname));
}

// Every request this client makes goes through a fetch that never follows a redirect, stays on the
// agent's own origin and is bounded by `timeoutMs` (the signal also covers reading the body).
// The bearer goes only to the agent's own origin, and only over TLS or loopback HTTP; the card is
// public and carries no credentials.
// The transport URL comes from the agent card and file URLs from the task, so either could name
// another host; the check runs before the request.
const guardedFetch = (baseUrl: string, timeoutMs: number, token?: string): typeof fetch => {
  const origin = new URL(baseUrl).origin;
  return async (url, init = {}) => {
    const target = new URL(url instanceof Request ? url.url : url).origin;
    if (target !== origin) {
      throw new Error(token === undefined
        ? `data-agent: refusing to fetch the agent card from ${target}`
        : `data-agent: refusing to send the token to ${target}`);
    }
    if (token !== undefined && !mayCarryToken(target)) {
      throw new Error(`data-agent: refusing to send the token over plain HTTP to ${target}`);
    }
    const headers = new Headers(init.headers);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    const bound = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, bound]) : bound;
    return fetch(url, { ...init, headers, redirect: 'error', signal });
  };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isPending = (task: Task) =>
  task.status?.state === TaskState.TASK_STATE_SUBMITTED || task.status?.state === TaskState.TASK_STATE_WORKING;

/** A one-shot deadline: `expired` settles and `signal` aborts after the delay, unless cancelled. */
export interface Deadline { expired: Promise<void>; signal: AbortSignal; cancel: () => void }

export const realTimer = (ms: number): Deadline => {
  const controller = new AbortController();
  const expired = new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve()));
  const handle = setTimeout(() => controller.abort(), ms);
  return { expired, signal: controller.signal, cancel: () => clearTimeout(handle) };
};

export interface PollDeps {
  getTask: (id: string, signal: AbortSignal) => Promise<Task>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  timer: (ms: number) => Deadline;
}

/**
 * Polls a submitted or working task until it settles, failing once `timeoutMs` has passed.
 * `first` is the send result, or the send itself so that it is bounded by the same deadline.
 * Every request is bounded by the time left, and a result that lands after the deadline fails.
 */
export async function awaitTask(
  first: SendMessageResult | ((signal: AbortSignal) => Promise<SendMessageResult>),
  deps: PollDeps,
  opts: { pollMs: number; timeoutMs: number },
): Promise<Task> {
  const started = deps.now();
  const left = () => opts.timeoutMs - (deps.now() - started);
  const bounded = async <T>(id: string, call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const late = () => new Error(`data-agent: task ${id} did not finish within ${opts.timeoutMs} ms`);
    const deadline = deps.timer(Math.max(left(), 0));
    try {
      const result = await Promise.race([call(deadline.signal), deadline.expired.then((): never => { throw late(); })]);
      if (left() < 0) throw late();
      return result;
    } finally {
      deadline.cancel();
    }
  };
  const sent = typeof first === 'function' ? await bounded('unknown', first) : first;
  // The data-agent always answers with a task; a bare message means a different agent.
  if (!('status' in sent)) throw new Error('data-agent: expected a task, got a message');
  let task: Task = sent;
  while (isPending(task)) {
    if (left() <= 0) {
      throw new Error(`data-agent: task ${task.id} did not finish within ${opts.timeoutMs} ms`);
    }
    await deps.sleep(Math.min(opts.pollMs, left()));
    const id = task.id;
    task = await bounded(id, (signal) => deps.getTask(id, signal));
  }
  return task;
}

// A plain object of table name -> non-negative integer; anything else is dropped as a whole.
function tableCounts(value: unknown): Record<string, number> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  const valid = entries.every(([, n]) => typeof n === 'number' && Number.isInteger(n) && n >= 0);
  return valid ? Object.fromEntries(entries) as Record<string, number> : null;
}

// Rejected with a refusal-shaped text whose reason is not in this build's list: `unknown`, so a
// newer server's new reason is a refusal to the caller, not a generic failure. `unknown skill`
// has no prefix and stays without one.
function refusalOf(text: string | undefined): ClientRefusal | null {
  const known = parseRefusal(text);
  if (known !== null) return known;
  return text?.startsWith(REFUSAL_PREFIX) ? 'unknown' : null;
}

/** Reads a settled task into a SkillResult; a file part must carry a valid sha256 and size. */
export function summarizeTask(task: Task): SkillResult {
  const result: SkillResult = {
    state: TaskState[task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED], data: [], files: [],
  };
  const text = task.status?.message?.parts.find((p) => p.content?.$case === 'text')?.content;
  if (text?.$case === 'text') result.message = text.value;
  const refusal = task.status?.state === TaskState.TASK_STATE_REJECTED ? refusalOf(result.message) : null;
  if (refusal !== null) result.refusal = refusal;
  for (const artifact of task.artifacts) {
    for (const part of artifact.parts) {
      if (part.content?.$case === 'data') result.data.push(part.content.value);
      if (part.content?.$case === 'url') {
        const sha256: unknown = part.metadata?.sha256;
        const bytes: unknown = part.metadata?.bytes;
        if (typeof sha256 !== 'string' || !SHA256.test(sha256) || typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 1) {
          throw new Error('data-agent: file part without a valid sha256/bytes');
        }
        const file: SkillFile = { url: part.content.value, sha256, bytes };
        const schemaVersion: unknown = part.metadata?.schemaVersion;
        if (typeof schemaVersion === 'number' && Number.isInteger(schemaVersion) && schemaVersion >= 1) {
          file.schemaVersion = schemaVersion;
        }
        const tables = tableCounts(part.metadata?.tables);
        if (tables !== null) file.tables = tables;
        const reused: unknown = part.metadata?.reused;
        if (typeof reused === 'boolean') file.reused = reused;
        const builtAt: unknown = part.metadata?.builtAt;
        if (typeof builtAt === 'string' && !Number.isNaN(Date.parse(builtAt))) file.builtAt = builtAt;
        result.files.push(file);
      }
    }
  }
  return result;
}

export type RunOpts = { pollMs?: number; timeoutMs?: number };

export interface DataAgentClient {
  runSkill(payload: Record<string, unknown>, opts?: RunOpts): Promise<SkillResult>;
  downloadFile(url: string): Promise<Buffer>;
}

/**
 * One SDK client for the life of this object: the agent card is read once, on the first call, not
 * once per call (three tunnel round trips per search before). A creation that failed is dropped,
 * so the next call tries again instead of failing forever on a tunnel that was briefly down.
 */
export function createDataAgentClient(baseUrl: string, token: string): DataAgentClient {
  // The fetch's own bound is the widest one; each call's deadline arrives as its abort signal.
  const fetchImpl = guardedFetch(baseUrl, DEFAULT_TIMEOUT_MS, token);
  let sdk: Promise<Client> | undefined;
  // The card is read under the deadline of the call that triggers it; a failed read is retried.
  const connect = (timeoutMs: number): Promise<Client> => {
    if (sdk === undefined) {
      const attempt = new ClientFactory({
        transports: [new JsonRpcTransportFactory({ fetchImpl })],
        preferredTransports: ['JSONRPC'],
        clientConfig: { polling: true },
        // Card discovery gets its own guarded fetch: no redirects, no token, same origin, bounded.
        cardResolver: new DefaultAgentCardResolver({ fetchImpl: guardedFetch(baseUrl, timeoutMs) }),
      }).createFromUrl(baseUrl);
      sdk = attempt;
      attempt.catch(() => { if (sdk === attempt) sdk = undefined; });
    }
    return sdk;
  };

  return {
    async runSkill(payload, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const client = await connect(timeoutMs);
      const message = {
        tenant: '', metadata: undefined, configuration: undefined,
        message: {
          messageId: randomUUID(), contextId: '', taskId: '', role: Role.ROLE_USER,
          metadata: undefined, extensions: [], referenceTaskIds: [],
          parts: [{ content: { $case: 'data' as const, value: payload }, metadata: undefined, filename: '', mediaType: 'application/json' }],
        },
      };
      const task = await awaitTask((signal) => client.sendMessage(message, { signal }), {
        getTask: (id, signal) => client.getTask({ tenant: '', id }, { signal }),
        sleep,
        now: Date.now,
        timer: realTimer,
      }, { pollMs: opts.pollMs ?? DEFAULT_POLL_MS, timeoutMs });
      return summarizeTask(task);
    },
    async downloadFile(url) {
      const res = await fetchImpl(url);
      if (!res.ok) throw new Error(`data-agent: download failed with HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
  };
}

const REVISION_SHA = /^[0-9a-f]{40}$/;

/**
 * The commit the service says it runs, from its public /healthz: the same guarded fetch as every
 * other request (no redirects, same origin, bounded) and no token, so it works with none set.
 * Anything but a 40-hex string — a null, a missing field from an older service, junk — is `null`:
 * a revision the service did not name is never guessed. `uptimeSeconds` is the service's own monotonic
 * uptime, or null when it is not a number (an older service). A body without `ok: true` gives `problem`, the stderr line saying so. An HTTP error or a non-JSON body throws.
 */
export async function readServiceRevision(baseUrl: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<{ revision: string | null; uptimeSeconds: number | null; problem?: string }> {
  const res = await guardedFetch(baseUrl, timeoutMs)(new URL('/healthz', baseUrl).href);
  if (!res.ok) throw new Error(`data-agent: /healthz answered HTTP ${res.status}`);
  const body: unknown = await res.json();
  const fields = typeof body === 'object' && body !== null ? (body as { ok?: unknown; revision?: unknown; uptimeSeconds?: unknown }) : {};
  // A service that does not say it is healthy names no revision, whatever else the body holds.
  if (fields.ok !== true) {
    return { revision: null, uptimeSeconds: null, problem: 'data-agent: /healthz did not answer ok:true' };
  }
  const { revision, uptimeSeconds } = fields;
  return {
    revision: typeof revision === 'string' && REVISION_SHA.test(revision) ? revision : null,
    // Only the type is checked here: whether the number is a usable uptime is the command's rule.
    uptimeSeconds: typeof uptimeSeconds === 'number' ? uptimeSeconds : null,
  };
}

/** One call on a client of its own; for one-shot callers. */
export function runSkill(baseUrl: string, token: string, payload: Record<string, unknown>, opts: RunOpts = {}): Promise<SkillResult> {
  return createDataAgentClient(baseUrl, token).runSkill(payload, opts);
}

export function downloadFile(baseUrl: string, url: string, token: string): Promise<Buffer> {
  return createDataAgentClient(baseUrl, token).downloadFile(url);
}

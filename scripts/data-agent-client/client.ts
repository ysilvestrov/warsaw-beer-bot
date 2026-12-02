import { randomUUID } from 'node:crypto';
import { Role, TaskState, type SendMessageResult, type Task } from '@a2a-js/sdk';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from '@a2a-js/sdk/client';

export interface SkillResult {
  state: string;
  /** The text of the final status message, when it has one. */
  message?: string;
  data: unknown[];
  files: { url: string; sha256: string; bytes: number }[];
}

const DEFAULT_POLL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/;

// Every request this client makes goes through a fetch that never follows a redirect, stays on the
// agent's own origin and is bounded by `timeoutMs` (the signal also covers reading the body).
// The bearer goes only to the agent's own origin; the card is public and carries no credentials.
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

/** Reads a settled task into a SkillResult; a file part must carry a valid sha256 and size. */
export function summarizeTask(task: Task): SkillResult {
  const result: SkillResult = {
    state: TaskState[task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED], data: [], files: [],
  };
  const text = task.status?.message?.parts.find((p) => p.content?.$case === 'text')?.content;
  if (text?.$case === 'text') result.message = text.value;
  for (const artifact of task.artifacts) {
    for (const part of artifact.parts) {
      if (part.content?.$case === 'data') result.data.push(part.content.value);
      if (part.content?.$case === 'url') {
        const sha256: unknown = part.metadata?.sha256;
        const bytes: unknown = part.metadata?.bytes;
        if (typeof sha256 !== 'string' || !SHA256.test(sha256) || typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 1) {
          throw new Error('data-agent: file part without a valid sha256/bytes');
        }
        result.files.push({ url: part.content.value, sha256, bytes });
      }
    }
  }
  return result;
}

export async function runSkill(
  baseUrl: string,
  token: string,
  payload: Record<string, unknown>,
  opts: { pollMs?: number; timeoutMs?: number } = {},
): Promise<SkillResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: guardedFetch(baseUrl, timeoutMs, token) })],
    preferredTransports: ['JSONRPC'],
    clientConfig: { polling: true },
    // Card discovery gets its own guarded fetch: no redirects, no token, same origin, bounded.
    cardResolver: new DefaultAgentCardResolver({ fetchImpl: guardedFetch(baseUrl, timeoutMs) }),
  });
  const client = await factory.createFromUrl(baseUrl);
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
}

export async function downloadFile(baseUrl: string, url: string, token: string): Promise<Buffer> {
  const res = await guardedFetch(baseUrl, DEFAULT_TIMEOUT_MS, token)(url);
  if (!res.ok) throw new Error(`data-agent: download failed with HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

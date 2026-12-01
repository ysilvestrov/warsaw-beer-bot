import { randomUUID } from 'node:crypto';
import { Role, TaskState, type SendMessageResult, type Task } from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import { parseRefusal, type RefusalReason } from '../../src/data-agent/skills/refusal';

export interface SkillResult {
  state: string;
  /** The text of the final status message, when it has one. */
  message?: string;
  data: unknown[];
  files: { url: string; sha256: string; bytes: number }[];
  /** Why the agent refused, when the task was rejected with a refusal text (not `unknown skill`). */
  refusal?: RefusalReason;
}

const DEFAULT_POLL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/;

// The bearer goes only to the agent's own origin. The transport URL comes from the agent card
// and file URLs from the task, so either could name another host; the check runs before the
// request, inside the fetch the SDK's transport uses too.
const withToken = (baseUrl: string, token: string): typeof fetch => {
  const origin = new URL(baseUrl).origin;
  return async (url, init = {}) => {
    const target = new URL(url instanceof Request ? url.url : url).origin;
    if (target !== origin) throw new Error(`data-agent: refusing to send the token to ${target}`);
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    return fetch(url, { ...init, headers, redirect: 'error' });
  };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isPending = (task: Task) =>
  task.status?.state === TaskState.TASK_STATE_SUBMITTED || task.status?.state === TaskState.TASK_STATE_WORKING;

export interface PollDeps {
  getTask: (id: string) => Promise<Task>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Polls a submitted or working task until it settles, failing once `timeoutMs` has passed. */
export async function awaitTask(
  first: SendMessageResult,
  deps: PollDeps,
  opts: { pollMs: number; timeoutMs: number },
): Promise<Task> {
  // The data-agent always answers with a task; a bare message means a different agent.
  if (!('status' in first)) throw new Error('data-agent: expected a task, got a message');
  const started = deps.now();
  let task: Task = first;
  while (isPending(task)) {
    if (deps.now() - started >= opts.timeoutMs) {
      throw new Error(`data-agent: task ${task.id} did not finish within ${opts.timeoutMs} ms`);
    }
    await deps.sleep(opts.pollMs);
    task = await deps.getTask(task.id);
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
  const refusal = task.status?.state === TaskState.TASK_STATE_REJECTED ? parseRefusal(result.message) : null;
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
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: withToken(baseUrl, token) })],
    preferredTransports: ['JSONRPC'],
    clientConfig: { polling: true },
  });
  const client = await factory.createFromUrl(baseUrl);
  const sent = await client.sendMessage({
    tenant: '', metadata: undefined, configuration: undefined,
    message: {
      messageId: randomUUID(), contextId: '', taskId: '', role: Role.ROLE_USER,
      metadata: undefined, extensions: [], referenceTaskIds: [],
      parts: [{ content: { $case: 'data', value: payload }, metadata: undefined, filename: '', mediaType: 'application/json' }],
    },
  });
  const task = await awaitTask(sent, {
    getTask: (id) => client.getTask({ tenant: '', id }),
    sleep,
    now: Date.now,
  }, { pollMs: opts.pollMs ?? DEFAULT_POLL_MS, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return summarizeTask(task);
}

export async function downloadFile(baseUrl: string, url: string, token: string): Promise<Buffer> {
  const res = await withToken(baseUrl, token)(url);
  if (!res.ok) throw new Error(`data-agent: download failed with HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

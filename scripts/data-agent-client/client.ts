import { randomUUID } from 'node:crypto';
import { Role, TaskState, type SendMessageResult, type Task } from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory, type Client } from '@a2a-js/sdk/client';
import { parseRefusal, type RefusalReason } from '../../src/data-agent/skills/refusal';

export interface SkillFile {
  url: string;
  sha256: string;
  bytes: number;
  /** The snapshot's schema head, when the part's metadata carries a valid one (an integer >= 1). */
  schemaVersion?: number;
  /** Row count per table, when the metadata carries a valid map (table name -> integer >= 0). */
  tables?: Record<string, number>;
}

export interface SkillResult {
  state: string;
  /** The text of the final status message, when it has one. */
  message?: string;
  data: unknown[];
  files: SkillFile[];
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

// A plain object of table name -> non-negative integer; anything else is dropped as a whole.
function tableCounts(value: unknown): Record<string, number> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  const valid = entries.every(([, n]) => typeof n === 'number' && Number.isInteger(n) && n >= 0);
  return valid ? Object.fromEntries(entries) as Record<string, number> : null;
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
        const file: SkillFile = { url: part.content.value, sha256, bytes };
        const schemaVersion: unknown = part.metadata?.schemaVersion;
        if (typeof schemaVersion === 'number' && Number.isInteger(schemaVersion) && schemaVersion >= 1) {
          file.schemaVersion = schemaVersion;
        }
        const tables = tableCounts(part.metadata?.tables);
        if (tables !== null) file.tables = tables;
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
  const fetchImpl = withToken(baseUrl, token);
  let sdk: Promise<Client> | undefined;
  const connect = (): Promise<Client> => {
    if (sdk === undefined) {
      const attempt = new ClientFactory({
        transports: [new JsonRpcTransportFactory({ fetchImpl })],
        preferredTransports: ['JSONRPC'],
        clientConfig: { polling: true },
      }).createFromUrl(baseUrl);
      sdk = attempt;
      attempt.catch(() => { if (sdk === attempt) sdk = undefined; });
    }
    return sdk;
  };

  return {
    async runSkill(payload, opts = {}) {
      const client = await connect();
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
    },
    async downloadFile(url) {
      const res = await fetchImpl(url);
      if (!res.ok) throw new Error(`data-agent: download failed with HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
  };
}

/** One call on a client of its own; for one-shot callers. */
export function runSkill(baseUrl: string, token: string, payload: Record<string, unknown>, opts: RunOpts = {}): Promise<SkillResult> {
  return createDataAgentClient(baseUrl, token).runSkill(payload, opts);
}

export function downloadFile(baseUrl: string, url: string, token: string): Promise<Buffer> {
  return createDataAgentClient(baseUrl, token).downloadFile(url);
}

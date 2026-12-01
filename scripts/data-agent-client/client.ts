import { randomUUID } from 'node:crypto';
import { Role, TaskState, type Task } from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';

export interface SkillResult {
  state: string;
  data: unknown[];
  files: { url: string; sha256: string; bytes: number }[];
}

const withToken = (token: string): typeof fetch => (url, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  return fetch(url, { ...init, headers });
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isPending = (task: Task) =>
  task.status?.state === TaskState.TASK_STATE_SUBMITTED || task.status?.state === TaskState.TASK_STATE_WORKING;

export async function runSkill(
  baseUrl: string,
  token: string,
  payload: Record<string, unknown>,
  opts: { pollMs?: number } = {},
): Promise<SkillResult> {
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: withToken(token) })],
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
  // The data-agent always answers with a task; a bare message means a different agent.
  if (!('status' in sent)) throw new Error('data-agent: expected a task, got a message');
  let task: Task = sent;
  while (isPending(task)) {
    await sleep(opts.pollMs ?? 3000);
    task = await client.getTask({ tenant: '', id: task.id });
  }
  const result: SkillResult = {
    state: TaskState[task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED], data: [], files: [],
  };
  for (const artifact of task.artifacts) {
    for (const part of artifact.parts) {
      if (part.content?.$case === 'data') result.data.push(part.content.value);
      if (part.content?.$case === 'url') {
        result.files.push({ url: part.content.value, sha256: part.metadata?.sha256, bytes: part.metadata?.bytes });
      }
    }
  }
  return result;
}

export async function downloadFile(url: string, token: string): Promise<Buffer> {
  const res = await withToken(token)(url);
  if (!res.ok) throw new Error(`data-agent: download failed with HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

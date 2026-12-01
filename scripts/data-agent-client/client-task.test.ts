import { Role, TaskState, type Message, type Part, type Task } from '@a2a-js/sdk';
import { awaitTask, summarizeTask } from './client';

const SHA = 'a'.repeat(64);

function task(state: TaskState | undefined, parts: Part[] = [], text?: string): Task {
  return {
    id: 't1', contextId: 'c1', history: [], metadata: undefined,
    status: state === undefined ? undefined : {
      state, timestamp: undefined,
      message: text === undefined ? undefined : {
        messageId: 'm', contextId: 'c1', taskId: 't1', role: Role.ROLE_AGENT, metadata: undefined, extensions: [], referenceTaskIds: [],
        parts: [{ content: { $case: 'text', value: text }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
      },
    },
    artifacts: parts.length === 0 ? [] : [{ artifactId: 'a', name: 'snapshot', description: '', parts, metadata: undefined, extensions: [] }],
  };
}

const urlPart = (metadata: Record<string, unknown> | undefined): Part =>
  ({ content: { $case: 'url', value: 'http://127.0.0.1:9/files/snapshots/x' }, metadata, filename: '', mediaType: 'application/gzip' });

const message: Message = {
  messageId: 'm', contextId: 'c1', taskId: '', role: Role.ROLE_AGENT, metadata: undefined, extensions: [], referenceTaskIds: [],
  parts: [{ content: { $case: 'text', value: 'hi' }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
};

// A fake clock: each sleep advances time by exactly the requested interval; nothing really waits.
function fakes(answers: Task[]) {
  let now = 0;
  const asked: string[] = [];
  return {
    asked,
    deps: {
      now: () => now,
      sleep: async (ms: number) => { now += ms; },
      getTask: async (id: string) => { asked.push(id); return answers[Math.min(asked.length - 1, answers.length - 1)]; },
    },
  };
}

describe('awaitTask', () => {
  test('a bare message instead of a task is refused', async () => {
    const { deps } = fakes([]);
    await expect(awaitTask(message, deps, { pollMs: 30, timeoutMs: 100 }))
      .rejects.toThrow('data-agent: expected a task, got a message');
  });

  test('a finished task is returned without polling', async () => {
    const { deps, asked } = fakes([]);
    const done = task(TaskState.TASK_STATE_COMPLETED);
    expect({ result: await awaitTask(done, deps, { pollMs: 30, timeoutMs: 100 }), asked }).toEqual({ result: done, asked: [] });
  });

  test('a task with no status is not polled', async () => {
    const { deps, asked } = fakes([]);
    const bare = task(undefined);
    expect({ result: await awaitTask(bare, deps, { pollMs: 30, timeoutMs: 100 }), asked }).toEqual({ result: bare, asked: [] });
  });

  test('a working task is polled until it finishes', async () => {
    const done = task(TaskState.TASK_STATE_COMPLETED);
    const { deps, asked } = fakes([task(TaskState.TASK_STATE_WORKING), done]);
    expect({ result: await awaitTask(task(TaskState.TASK_STATE_SUBMITTED), deps, { pollMs: 30, timeoutMs: 100 }), asked })
      .toEqual({ result: done, asked: ['t1', 't1'] });
  });

  test('a task that finishes on the last poll before the deadline is returned', async () => {
    const working = task(TaskState.TASK_STATE_WORKING);
    const done = task(TaskState.TASK_STATE_COMPLETED);
    const { deps, asked } = fakes([working, working, working, done]);
    expect({ result: await awaitTask(working, deps, { pollMs: 30, timeoutMs: 100 }), polls: asked.length })
      .toEqual({ result: done, polls: 4 });
  });

  test('a task that never finishes fails at the deadline', async () => {
    const working = task(TaskState.TASK_STATE_WORKING);
    const { deps, asked } = fakes([working]);
    await expect(awaitTask(working, deps, { pollMs: 30, timeoutMs: 100 }))
      .rejects.toThrow('data-agent: task t1 did not finish within 100 ms');
    expect(asked.length).toBe(4);
  });
});

describe('summarizeTask', () => {
  test('reports the state name, the final status text and a valid file', () => {
    expect(summarizeTask(task(TaskState.TASK_STATE_COMPLETED, [urlPart({ sha256: SHA, bytes: 12 })], 'done'))).toEqual({
      state: 'TASK_STATE_COMPLETED', message: 'done', data: [],
      files: [{ url: 'http://127.0.0.1:9/files/snapshots/x', sha256: SHA, bytes: 12 }],
    });
  });

  test('collects data parts', () => {
    const data: Part = { content: { $case: 'data', value: { n: 1 } }, metadata: undefined, filename: '', mediaType: 'application/json' };
    expect(summarizeTask(task(TaskState.TASK_STATE_COMPLETED, [data])))
      .toEqual({ state: 'TASK_STATE_COMPLETED', data: [{ n: 1 }], files: [] });
  });

  test('a task with no status reports the unspecified state', () => {
    expect(summarizeTask(task(undefined))).toEqual({ state: 'TASK_STATE_UNSPECIFIED', data: [], files: [] });
  });

  test.each([
    ['no metadata', undefined],
    ['no sha256', { bytes: 12 }],
    ['uppercase sha256', { sha256: 'A'.repeat(64), bytes: 12 }],
    ['short sha256', { sha256: 'a'.repeat(63), bytes: 12 }],
    ['no bytes', { sha256: SHA }],
    ['zero bytes', { sha256: SHA, bytes: 0 }],
    ['fractional bytes', { sha256: SHA, bytes: 1.5 }],
    ['bytes as a string', { sha256: SHA, bytes: '12' }],
  ])('a file part with %s is refused', (_label, metadata) => {
    expect(() => summarizeTask(task(TaskState.TASK_STATE_COMPLETED, [urlPart(metadata)])))
      .toThrow('data-agent: file part without a valid sha256/bytes');
  });

  test('the smallest valid size, one byte, is accepted', () => {
    expect(summarizeTask(task(TaskState.TASK_STATE_COMPLETED, [urlPart({ sha256: SHA, bytes: 1 })])).files)
      .toEqual([{ url: 'http://127.0.0.1:9/files/snapshots/x', sha256: SHA, bytes: 1 }]);
  });
});

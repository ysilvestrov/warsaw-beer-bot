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
// The deadline timer is injected too: by default it never fires; `fire` makes it expire at once.
function fakes(answers: Task[], opts: { fire?: boolean; lateBy?: number } = {}) {
  let now = 0;
  const asked: string[] = [];
  const timers: number[] = [];
  const signals: AbortSignal[] = [];
  return {
    asked, timers, signals,
    deps: {
      now: () => now,
      sleep: async (ms: number) => { now += ms; },
      getTask: async (id: string, signal: AbortSignal) => {
        asked.push(id);
        signals.push(signal);
        now += opts.lateBy ?? 0;
        return answers[Math.min(asked.length - 1, answers.length - 1)];
      },
      timer: (ms: number) => {
        timers.push(ms);
        return { expired: opts.fire ? Promise.resolve() : new Promise<void>(() => undefined), signal: new AbortController().signal, cancel: () => undefined };
      },
    },
  };
}
const never = <T>() => new Promise<T>(() => undefined);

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

  test('a result that arrives after the deadline is rejected, not returned', async () => {
    const working = task(TaskState.TASK_STATE_WORKING);
    const { deps } = fakes([task(TaskState.TASK_STATE_COMPLETED)], { lateBy: 500 });
    await expect(awaitTask(working, deps, { pollMs: 30, timeoutMs: 100 }))
      .rejects.toThrow('data-agent: task t1 did not finish within 100 ms');
  });

  test('a poll that never answers fails with the deadline message once the timer fires', async () => {
    const working = task(TaskState.TASK_STATE_WORKING);
    const { deps } = fakes([], { fire: true });
    deps.getTask = () => never<Task>();
    await expect(awaitTask(working, deps, { pollMs: 30, timeoutMs: 100 }))
      .rejects.toThrow('data-agent: task t1 did not finish within 100 ms');
  });

  test('a send that never answers fails with the deadline message once the timer fires', async () => {
    const { deps } = fakes([], { fire: true });
    await expect(awaitTask(() => never<Task>(), deps, { pollMs: 30, timeoutMs: 100 }))
      .rejects.toThrow('data-agent: task unknown did not finish within 100 ms');
  });

  test('every request is bounded by the time left, send included', async () => {
    const working = task(TaskState.TASK_STATE_WORKING);
    const done = task(TaskState.TASK_STATE_COMPLETED);
    const { deps, timers, signals } = fakes([working, done]);
    const result = await awaitTask(async () => working, deps, { pollMs: 30, timeoutMs: 100 });
    expect({ result, timers, signalsGiven: signals.length }).toEqual({ result: done, timers: [100, 70, 40], signalsGiven: 2 });
  });

  test('the sleep never runs past the deadline', async () => {
    const working = task(TaskState.TASK_STATE_WORKING);
    const slept: number[] = [];
    const { deps } = fakes([working]);
    const sleep = deps.sleep;
    deps.sleep = async (ms) => { slept.push(ms); await sleep(ms); };
    await expect(awaitTask(working, deps, { pollMs: 30, timeoutMs: 100 })).rejects.toThrow('did not finish within 100 ms');
    expect(slept).toEqual([30, 30, 30, 10]);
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

  test('a rejected task with a refusal text carries the reason', () => {
    expect(summarizeTask(task(TaskState.TASK_STATE_REJECTED, [], 'refused: circuit_open'))).toEqual({
      state: 'TASK_STATE_REJECTED', message: 'refused: circuit_open', refusal: 'circuit_open', data: [], files: [],
    });
  });

  test.each([
    ['a reason a newer server may use', 'refused: quota_exceeded'],
    ['an empty reason', 'refused: '],
    ['a known reason in another case', 'refused: BUSY'],
  ])('a rejection with %s carries the unknown refusal', (_name, text) => {
    expect(summarizeTask(task(TaskState.TASK_STATE_REJECTED, [], text))).toEqual({
      state: 'TASK_STATE_REJECTED', message: text, refusal: 'unknown', data: [], files: [],
    });
  });

  test.each([
    ['a status text that only resembles a refusal', 'refused:busy'],
    ['a status text with the prefix not at its start', 'task refused: busy'],
  ])('a rejection with %s carries no refusal', (_name, text) => {
    expect(summarizeTask(task(TaskState.TASK_STATE_REJECTED, [], text)))
      .toEqual({ state: 'TASK_STATE_REJECTED', message: text, data: [], files: [] });
  });

  test.each([
    ['a rejected unknown skill', TaskState.TASK_STATE_REJECTED, 'unknown skill', 'TASK_STATE_REJECTED'],
    ['a refusal text on a completed task', TaskState.TASK_STATE_COMPLETED, 'refused: busy', 'TASK_STATE_COMPLETED'],
    ['a refusal text on a failed task', TaskState.TASK_STATE_FAILED, 'refused: busy', 'TASK_STATE_FAILED'],
  ])('%s carries no refusal', (_name, state, text, name) => {
    expect(summarizeTask(task(state, [], text))).toEqual({ state: name, message: text, data: [], files: [] });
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

  const URL_X = 'http://127.0.0.1:9/files/snapshots/x';
  const fileOf = (metadata: Record<string, unknown>) =>
    summarizeTask(task(TaskState.TASK_STATE_COMPLETED, [urlPart({ sha256: SHA, bytes: 12, ...metadata })])).files;

  test('carries a valid schema version and table counts from the file metadata', () => {
    expect(fileOf({ schemaVersion: 51, tables: { beers: 3, pubs: 0 } }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, schemaVersion: 51, tables: { beers: 3, pubs: 0 } }]);
  });

  test('the smallest schema version, 1, and an empty table map are accepted', () => {
    expect(fileOf({ schemaVersion: 1, tables: {} }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, schemaVersion: 1, tables: {} }]);
  });

  test.each([
    ['zero', 0], ['negative', -1], ['fractional', 1.5], ['a string', '51'], ['null', null],
  ])('a schema version that is %s is left out', (_label, schemaVersion) => {
    expect(fileOf({ schemaVersion, tables: { beers: 3 } }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, tables: { beers: 3 } }]);
  });

  test.each([
    ['an array', [1, 2]], ['null', null], ['a string', 'beers'], ['a negative count', { beers: -1 }],
    ['a fractional count', { beers: 1.5 }], ['a count as a string', { beers: '3' }],
    ['one bad count among good ones', { beers: 3, pubs: '1' }],
  ])('a table map that is %s is left out as a whole', (_label, tables) => {
    expect(fileOf({ schemaVersion: 51, tables }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, schemaVersion: 51 }]);
  });

  test.each([[true], [false]])('carries reused: %s from the file metadata', (reused) => {
    expect(fileOf({ schemaVersion: 51, reused }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, schemaVersion: 51, reused }]);
  });

  test('carries a valid builtAt from the file metadata', () => {
    expect(fileOf({ schemaVersion: 51, builtAt: '2026-12-02T10:00:00.000Z' }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, schemaVersion: 51, builtAt: '2026-12-02T10:00:00.000Z' }]);
  });

  test.each([['text that is no date', 'yesterday'], ['a number', 1_700_000_000], ['null', null]])('a builtAt that is %s is left out', (_label, builtAt) => {
    expect(fileOf({ schemaVersion: 51, builtAt }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, schemaVersion: 51 }]);
  });

  test.each([['a string', 'yes'], ['a number', 1], ['null', null]])('a reused flag that is %s is left out', (_label, reused) => {
    expect(fileOf({ schemaVersion: 51, reused }))
      .toStrictEqual([{ url: URL_X, sha256: SHA, bytes: 12, schemaVersion: 51 }]);
  });

  test('the smallest valid size, one byte, is accepted', () => {
    expect(summarizeTask(task(TaskState.TASK_STATE_COMPLETED, [urlPart({ sha256: SHA, bytes: 1 })])).files)
      .toEqual([{ url: 'http://127.0.0.1:9/files/snapshots/x', sha256: SHA, bytes: 1 }]);
  });
});

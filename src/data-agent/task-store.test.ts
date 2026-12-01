import { TaskState, type Task } from '@a2a-js/sdk';
import { InMemoryTaskStore, ServerCallContext, type TaskStore } from '@a2a-js/sdk/server';
import { createBoundedTaskStore } from './task-store';

const ctx = new ServerCallContext();
const TTL = 15 * 60_000;

function task(id: string, state: TaskState, timestamp = '2026-12-01T10:00:00.000Z'): Task {
  return {
    id, contextId: `ctx-${id}`, status: { state, message: undefined, timestamp },
    artifacts: [], history: [], metadata: undefined,
  };
}

function clocked(maxTasks = 500) {
  const clock = { now: 1_000_000 };
  const store = createBoundedTaskStore({ ttlMs: TTL, maxTasks, now: () => clock.now });
  const known = async (ids: string[]) => {
    const found: string[] = [];
    for (const id of ids) found.push((await store.load(id, ctx))?.id ?? '-');
    return found;
  };
  return { clock, store, known };
}

const { TASK_STATE_SUBMITTED: SUBMITTED, TASK_STATE_WORKING: WORKING, TASK_STATE_COMPLETED: COMPLETED } = TaskState;

describe('expiry', () => {
  test('a terminal task is readable at ttlMs - 1 and gone at ttlMs', async () => {
    const { clock, store } = clocked();
    await store.save(task('a', COMPLETED), ctx);
    clock.now += TTL - 1;
    const before = await store.load('a', ctx);
    clock.now += 1;
    const after = await store.load('a', ctx);
    expect({ before: before?.id, after }).toEqual({ before: 'a', after: undefined });
  });

  test.each([
    ['FAILED', TaskState.TASK_STATE_FAILED],
    ['REJECTED', TaskState.TASK_STATE_REJECTED],
    ['CANCELED', TaskState.TASK_STATE_CANCELED],
  ])('%s is terminal as well', async (_name, state) => {
    const { clock, store } = clocked();
    await store.save(task('a', state), ctx);
    clock.now += TTL;
    expect(await store.load('a', ctx)).toBeUndefined();
  });

  test('an unfinished task does not expire with time', async () => {
    const { clock, store, known } = clocked();
    await store.save(task('s', SUBMITTED), ctx);
    await store.save(task('w', WORKING), ctx);
    clock.now += 10 * TTL;
    expect(await known(['s', 'w'])).toEqual(['s', 'w']);
  });

  test('the clock starts when the task first becomes terminal, not when it was first saved', async () => {
    const { clock, store, known } = clocked();
    await store.save(task('a', WORKING), ctx);
    clock.now += TTL;
    await store.save(task('a', COMPLETED), ctx);
    clock.now += TTL - 1;
    const before = await known(['a']);
    clock.now += 1;
    expect({ before, after: await known(['a']) }).toEqual({ before: ['a'], after: ['-'] });
  });

  test('re-saving a terminal task does not extend its life', async () => {
    const { clock, store, known } = clocked();
    await store.save(task('a', COMPLETED), ctx);
    clock.now += TTL - 1;
    await store.save(task('a', COMPLETED, '2026-12-01T10:14:59.999Z'), ctx);
    clock.now += 1;
    expect(await known(['a'])).toEqual(['-']);
  });

  test('an expired task is evicted by a save, not only by a load of it', async () => {
    const { clock, store, known } = clocked(2);
    await store.save(task('old', COMPLETED), ctx);
    await store.save(task('run', WORKING), ctx);
    clock.now += TTL;
    // Two live tasks fit the cap only because the expired one is gone first.
    await store.save(task('new', WORKING), ctx);
    expect(await known(['old', 'run', 'new'])).toEqual(['-', 'run', 'new']);
  });
});

describe('the cap', () => {
  test('a third terminal task evicts the oldest terminal one, and an unfinished one stays', async () => {
    const { clock, store, known } = clocked(2);
    await store.save(task('run', WORKING), ctx);
    await store.save(task('t1', COMPLETED), ctx);
    clock.now += 1;
    await store.save(task('t2', COMPLETED), ctx);
    expect(await known(['run', 't1', 't2'])).toEqual(['run', '-', 't2']);
  });

  test('terminal tasks are evicted oldest first by when they became terminal', async () => {
    const { clock, store, known } = clocked(2);
    await store.save(task('early', WORKING), ctx);
    await store.save(task('late', COMPLETED), ctx);
    clock.now += 1;
    await store.save(task('early', COMPLETED), ctx);
    await store.save(task('third', WORKING), ctx);
    expect(await known(['early', 'late', 'third'])).toEqual(['early', '-', 'third']);
  });

  test('with no terminal task the oldest unfinished one is evicted', async () => {
    const { store, known } = clocked(2);
    await store.save(task('w1', WORKING), ctx);
    await store.save(task('w2', SUBMITTED), ctx);
    await store.save(task('w3', WORKING), ctx);
    expect(await known(['w1', 'w2', 'w3'])).toEqual(['-', 'w2', 'w3']);
  });

  test('re-saving the same task does not count it twice', async () => {
    const { store, known } = clocked(2);
    await store.save(task('a', SUBMITTED), ctx);
    await store.save(task('a', WORKING), ctx);
    await store.save(task('a', COMPLETED), ctx);
    await store.save(task('b', COMPLETED), ctx);
    expect(await known(['a', 'b'])).toEqual(['a', 'b']);
  });

  test('re-saving keeps a task in its place: the first saved is still the oldest unfinished', async () => {
    const { store, known } = clocked(2);
    await store.save(task('w1', SUBMITTED), ctx);
    await store.save(task('w2', SUBMITTED), ctx);
    await store.save(task('w1', WORKING), ctx);
    await store.save(task('w3', WORKING), ctx);
    expect(await known(['w1', 'w2', 'w3'])).toEqual(['-', 'w2', 'w3']);
  });
});

describe('the TaskStore contract, as InMemoryTaskStore keeps it', () => {
  test('an id never saved loads as undefined', async () => {
    const { store } = clocked();
    expect(await store.load('nope', ctx)).toBeUndefined();
  });

  test('a later save overwrites the earlier one', async () => {
    const { store } = clocked();
    await store.save(task('a', WORKING), ctx);
    await store.save(task('a', COMPLETED), ctx);
    expect((await store.load('a', ctx))?.status?.state).toBe(COMPLETED);
  });

  test('save and load copy: mutating either side does not reach the stored task', async () => {
    const { store } = clocked();
    const saved = task('a', WORKING);
    await store.save(saved, ctx);
    saved.contextId = 'changed-after-save';
    const loaded = await store.load('a', ctx);
    loaded!.contextId = 'changed-after-load';
    expect((await store.load('a', ctx))?.contextId).toBe('ctx-a');
  });

  test('tasks are scoped by tenant: another tenant does not see them', async () => {
    const { store } = clocked();
    await store.save(task('a', WORKING), new ServerCallContext({ tenant: 't1' }));
    expect({
      other: await store.load('a', new ServerCallContext({ tenant: 't2' })),
      same: (await store.load('a', new ServerCallContext({ tenant: 't1' })))?.id,
    }).toEqual({ other: undefined, same: 'a' });
  });

  test('list answers what InMemoryTaskStore answers for the same live tasks', async () => {
    const tasks = [
      task('a', WORKING, '2026-12-01T10:00:01.000Z'),
      task('b', COMPLETED, '2026-12-01T10:00:03.000Z'),
      task('c', COMPLETED, '2026-12-01T10:00:02.000Z'),
    ];
    const { store } = clocked();
    const reference: TaskStore = new InMemoryTaskStore();
    for (const t of tasks) { await store.save(t, ctx); await reference.save(t, ctx); }
    const params = { tenant: '', contextId: '', status: TaskState.TASK_STATE_UNSPECIFIED, pageSize: 2, pageToken: '', historyLength: undefined, statusTimestampAfter: undefined, includeArtifacts: false };
    const ours = await store.list(params, ctx);
    expect({ ids: ours.tasks.map((t) => t.id), same: ours }).toEqual({ ids: ['b', 'c'], same: await reference.list(params, ctx) });
  });

  test('list leaves out an expired task', async () => {
    const { clock, store } = clocked();
    await store.save(task('a', COMPLETED), ctx);
    await store.save(task('b', WORKING), ctx);
    clock.now += TTL;
    const params = { tenant: '', contextId: '', status: TaskState.TASK_STATE_UNSPECIFIED, pageSize: 50, pageToken: '', historyLength: undefined, statusTimestampAfter: undefined, includeArtifacts: false };
    expect((await store.list(params, ctx)).tasks.map((t) => t.id)).toEqual(['b']);
  });
});

test.each([
  ['a zero cap', { ttlMs: TTL, maxTasks: 0 }, 'task store: maxTasks must be a positive integer'],
  ['a fractional cap', { ttlMs: TTL, maxTasks: 1.5 }, 'task store: maxTasks must be a positive integer'],
  ['a zero ttl', { ttlMs: 0, maxTasks: 2 }, 'task store: ttlMs must be a positive number'],
])('%s is refused', (_label, opts, message) => {
  expect(() => createBoundedTaskStore(opts)).toThrow(message);
});

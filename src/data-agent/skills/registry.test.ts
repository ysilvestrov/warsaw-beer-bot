import { Writable } from 'node:stream';
import pino from 'pino';
import { z } from 'zod';
import { createSkillRegistry, type SkillDef, type SkillOutcome } from './registry';

const ctx = { log: pino({ level: 'silent' }) };
const DONE: SkillOutcome = { kind: 'completed', parts: [] };

const echo: SkillDef<{ n: number }> = {
  id: 'echo',
  input: z.strictObject({ n: z.number() }),
  maxConcurrent: 1,
  run: async ({ n }) => ({
    kind: 'completed',
    parts: [{ content: { $case: 'data', value: { n } }, metadata: undefined, filename: '', mediaType: 'application/json' }],
  }),
};

// A skill whose every run waits on a promise the test settles by hand.
function gated(maxConcurrent = 1) {
  const pending: { resolve: () => void; reject: (err: Error) => void }[] = [];
  const def: SkillDef<Record<string, never>> = {
    id: 'gated',
    input: z.strictObject({}),
    maxConcurrent,
    run: () => new Promise<SkillOutcome>((resolve, reject) => {
      pending.push({ resolve: () => resolve(DONE), reject });
    }),
  };
  return { def, pending };
}

test('ids lists the registered skills in registration order', () => {
  expect(createSkillRegistry([echo, gated().def]).ids()).toEqual(['echo', 'gated']);
});

test('a registered skill runs on the request without its skill key', async () => {
  const outcome = await createSkillRegistry([echo]).dispatch({ skill: 'echo', n: 7 }, ctx);
  expect(outcome).toEqual({
    kind: 'completed',
    parts: [{ content: { $case: 'data', value: { n: 7 } }, metadata: undefined, filename: '', mediaType: 'application/json' }],
  });
});

test.each([
  ['an unknown id', { skill: 'drop_tables' }],
  ['a property of Object.prototype', { skill: 'constructor' }],
  ['a number', { skill: 1 }],
  ['a missing skill key', {}],
])('%s is an unknown skill', async (_name, request) => {
  expect(await createSkillRegistry([echo]).dispatch(request, ctx)).toEqual({ kind: 'unknown' });
});

test('an extra field under a strict schema is refused as invalid input', async () => {
  const outcome = await createSkillRegistry([echo]).dispatch({ skill: 'echo', n: 1, extra: true }, ctx);
  expect(outcome).toEqual({ kind: 'refused', reason: 'invalid_input' });
});

test('a field of the wrong type is refused as invalid input', async () => {
  const outcome = await createSkillRegistry([echo]).dispatch({ skill: 'echo', n: '1' }, ctx);
  expect(outcome).toEqual({ kind: 'refused', reason: 'invalid_input' });
});

test('a second concurrent call over maxConcurrent is refused as busy, and a later one runs', async () => {
  const { def, pending } = gated();
  const registry = createSkillRegistry([def]);
  const first = registry.dispatch({ skill: 'gated' }, ctx);
  const second = await registry.dispatch({ skill: 'gated' }, ctx);
  pending[0].resolve();
  const firstOutcome = await first;
  const third = registry.dispatch({ skill: 'gated' }, ctx);
  pending[1].resolve();
  expect({ second, first: firstOutcome, third: await third, runs: pending.length })
    .toEqual({ second: { kind: 'refused', reason: 'busy' }, first: DONE, third: DONE, runs: 2 });
});

test('maxConcurrent 2 admits two calls at once and refuses the third', async () => {
  const { def, pending } = gated(2);
  const registry = createSkillRegistry([def]);
  const first = registry.dispatch({ skill: 'gated' }, ctx);
  const second = registry.dispatch({ skill: 'gated' }, ctx);
  const third = await registry.dispatch({ skill: 'gated' }, ctx);
  pending[0].resolve();
  pending[1].resolve();
  expect({ first: await first, second: await second, third, runs: pending.length })
    .toEqual({ first: DONE, second: DONE, third: { kind: 'refused', reason: 'busy' }, runs: 2 });
});

test('a run that throws rethrows and frees its slot', async () => {
  const { def, pending } = gated();
  const registry = createSkillRegistry([def]);
  const first = registry.dispatch({ skill: 'gated' }, ctx);
  pending[0].reject(new Error('boom'));
  await expect(first).rejects.toThrow('boom');
  const next = registry.dispatch({ skill: 'gated' }, ctx);
  pending[1].resolve();
  expect(await next).toEqual(DONE);
});

test('an invalid or busy call does not reach onStart; an admitted one does, with its id', async () => {
  const { def, pending } = gated();
  const registry = createSkillRegistry([def, echo]);
  const started: string[] = [];
  const hooks = { onStart: (id: string) => { started.push(id); } };
  await registry.dispatch({ skill: 'echo', n: 'x' }, ctx, hooks);
  const first = registry.dispatch({ skill: 'gated' }, ctx, hooks);
  await registry.dispatch({ skill: 'gated' }, ctx, hooks);
  await registry.dispatch({ skill: 'nope' }, ctx, hooks);
  pending[0].resolve();
  await first;
  expect(started).toEqual(['gated']);
});

test('two definitions with the same id are refused', () => {
  expect(() => createSkillRegistry([echo, { ...echo }])).toThrow('skill registry: duplicate id echo');
});

test.each([[0], [-1], [1.5]])('maxConcurrent %s is refused', (maxConcurrent) => {
  expect(() => createSkillRegistry([{ ...echo, maxConcurrent }]))
    .toThrow('skill registry: maxConcurrent must be a positive integer for echo');
});

test('a schema whose parse throws is refused as invalid input, logged, and never runs', async () => {
  const lines: { msg: string; skill: string }[] = [];
  const sink = new Writable({ write(chunk: Buffer, _e, cb) { lines.push(JSON.parse(chunk.toString())); cb(); } });
  let runs = 0;
  const throwing: SkillDef<{ n: number }> = {
    id: 'throwing',
    input: z.strictObject({ n: z.number() }).refine(() => { throw new Error('refine blew up'); }),
    maxConcurrent: 1,
    run: async () => { runs += 1; return DONE; },
  };
  const outcome = await createSkillRegistry([throwing]).dispatch({ skill: 'throwing', n: 1 }, { log: pino(sink) });
  expect({ outcome, runs, logged: lines.map((l) => ({ msg: l.msg, skill: l.skill })) }).toEqual({
    outcome: { kind: 'refused', reason: 'invalid_input' },
    runs: 0,
    logged: [{ msg: 'data-agent: skill input check threw', skill: 'throwing' }],
  });
});

test('a skill may not take the reserved id unknown', () => {
  expect(() => createSkillRegistry([{ ...echo, id: 'unknown' }])).toThrow('skill registry: reserved id unknown');
});

describe('one log line per call', () => {
  // A spy logger and a clock that advances 42 ms between the start and the end of every call.
  function spied() {
    const lines: Record<string, unknown>[] = [];
    const sink = new Writable({ write(chunk: Buffer, _e, cb) { lines.push(JSON.parse(chunk.toString())); cb(); } });
    let t = 1_000;
    const now = () => { const v = t; t += 42; return v; };
    const fields = () => lines.map(({ level, msg, skill, outcome, reason, ms, ...rest }) => ({ level, msg, skill, outcome, reason, ms, rest: Object.keys(rest).sort() }));
    return { log: pino({ base: undefined, timestamp: false }, sink), now, fields };
  }
  const line = (skill: string, outcome: string, reason?: string) =>
    ({ level: 30, msg: 'data-agent: skill call', skill, outcome, reason, ms: 42, rest: [] });

  const refusing: SkillDef<Record<string, never>> = {
    id: 'refusing', input: z.strictObject({}), maxConcurrent: 1,
    run: async () => ({ kind: 'refused', reason: 'budget_exhausted' }),
  };
  const throwing: SkillDef<Record<string, never>> = {
    id: 'throwing', input: z.strictObject({}), maxConcurrent: 1,
    run: async () => { throw new Error('secret /var/lib/x'); },
  };

  test('a completed call logs its skill, outcome and duration', async () => {
    const spy = spied();
    await createSkillRegistry([echo], spy).dispatch({ skill: 'echo', n: 7 }, ctx);
    expect(spy.fields()).toEqual([line('echo', 'completed')]);
  });

  test('a refusal by the skill logs the reason', async () => {
    const spy = spied();
    await createSkillRegistry([refusing], spy).dispatch({ skill: 'refusing' }, ctx);
    expect(spy.fields()).toEqual([line('refusing', 'refused', 'budget_exhausted')]);
  });

  test('invalid input logs a refusal with invalid_input and nothing of the input', async () => {
    const spy = spied();
    await createSkillRegistry([echo], spy).dispatch({ skill: 'echo', n: 'SENTINEL-input' }, ctx);
    expect(spy.fields()).toEqual([line('echo', 'refused', 'invalid_input')]);
  });

  test('a busy refusal is logged as well', async () => {
    const spy = spied();
    const { def, pending } = gated();
    const registry = createSkillRegistry([def], spy);
    const first = registry.dispatch({ skill: 'gated' }, ctx);
    await registry.dispatch({ skill: 'gated' }, ctx);
    pending[0].resolve();
    await first;
    // The clock reads 1000 (first starts), 1042 and 1084 (the busy call), 1126 (first ends).
    expect(spy.fields()).toEqual([line('gated', 'refused', 'busy'), { ...line('gated', 'completed'), ms: 126 }]);
  });

  test('a run that throws logs a failure, without the error, and still rethrows', async () => {
    const spy = spied();
    const outcome = await createSkillRegistry([throwing], spy).dispatch({ skill: 'throwing' }, ctx).catch((e: unknown) => (e as Error).message);
    expect({ outcome, lines: spy.fields() }).toEqual({ outcome: 'secret /var/lib/x', lines: [line('throwing', 'failed')] });
  });

  test('an unknown skill logs no call line', async () => {
    const spy = spied();
    await createSkillRegistry([echo], spy).dispatch({ skill: 'nope' }, ctx);
    expect(spy.fields()).toEqual([]);
  });
});

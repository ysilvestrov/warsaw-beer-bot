import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { openDb, type DB } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { openWritableDb } from '../write-db';
import { createSkillRegistry } from './registry';
import { runStartSkill } from './run-start-skill';

const silent = pino({ level: 'silent' });
const ctx = { log: silent };
const NOW = new Date('2026-12-12T05:00:49.000Z');

function botDb(): { path: string; reader: DB } {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-run-start-')), 'bot.db');
  const reader = openDb(path);
  migrate(reader);
  return { path, reader };
}

const rows = (db: DB) => db.prepare('SELECT id, agent, started_at FROM agent_runs ORDER BY id').all();

test('a call writes one row with the service clock and answers with it', async () => {
  const { path, reader } = botDb();
  const registry = createSkillRegistry([runStartSkill({ openWritable: () => openWritableDb(path), sameDatabase: () => true, log: silent, now: () => NOW })]);
  const outcome = await registry.dispatch({ skill: 'run-start', agent: 'claude' }, ctx);
  expect(rows(reader)).toEqual([{ id: 1, agent: 'claude', started_at: '2026-12-12T05:00:49.000Z' }]);
  expect(outcome).toEqual({
    kind: 'completed',
    parts: [{
      content: { $case: 'data', value: { runId: 1, agent: 'claude', startedAt: '2026-12-12T05:00:49.000Z' } },
      metadata: undefined, filename: '', mediaType: 'application/json',
    }],
  });
});

test('an agent outside the list is invalid input and writes nothing', async () => {
  const { path, reader } = botDb();
  const registry = createSkillRegistry([runStartSkill({ openWritable: () => openWritableDb(path), sameDatabase: () => true, log: silent, now: () => NOW })]);
  expect(await registry.dispatch({ skill: 'run-start', agent: 'gemini' }, ctx)).toEqual({ kind: 'refused', reason: 'invalid_input' });
  expect(await registry.dispatch({ skill: 'run-start', agent: 'claude', extra: 1 }, ctx)).toEqual({ kind: 'refused', reason: 'invalid_input' });
  expect(rows(reader)).toEqual([]);
});

test('a database the service may not write is refused as db_not_writable', async () => {
  const skill = runStartSkill({
    openWritable: () => { throw Object.assign(new Error('attempt to write a readonly database'), { code: 'SQLITE_READONLY' }); },
    sameDatabase: () => true, log: silent, now: () => NOW,
  });
  expect(await skill.run({ agent: 'claude' }, ctx)).toEqual({ kind: 'refused', reason: 'db_not_writable' });
});

test('a locked database is refused as busy', async () => {
  const skill = runStartSkill({
    openWritable: () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); },
    sameDatabase: () => true, log: silent, now: () => NOW,
  });
  expect(await skill.run({ agent: 'agy' }, ctx)).toEqual({ kind: 'refused', reason: 'busy' });
});

test('any other error fails the task', async () => {
  const skill = runStartSkill({
    openWritable: () => { throw new Error('disk on fire'); },
    sameDatabase: () => true, log: silent, now: () => NOW,
  });
  await expect(skill.run({ agent: 'claude' }, ctx)).rejects.toThrow('disk on fire');
});

test('a replaced database file is refused before it is opened', async () => {
  let opened = 0;
  const skill = runStartSkill({
    openWritable: () => { opened += 1; return openDb(':memory:'); },
    sameDatabase: () => false, log: silent, now: () => NOW,
  });
  expect(await skill.run({ agent: 'claude' }, ctx)).toEqual({ kind: 'refused', reason: 'db_not_writable' });
  expect(opened).toBe(0);
});

test('a file renamed over the path during the open is refused, nothing written, the handle closed', async () => {
  const { path, reader } = botDb();
  const answers = [true, false];
  let handle: DB | undefined;
  const skill = runStartSkill({
    openWritable: () => { handle = openWritableDb(path); return handle; },
    sameDatabase: () => answers.shift()!, log: silent, now: () => NOW,
  });
  expect(await skill.run({ agent: 'claude' }, ctx)).toEqual({ kind: 'refused', reason: 'db_not_writable' });
  expect(rows(reader)).toEqual([]);
  expect(handle!.open).toBe(false);
});

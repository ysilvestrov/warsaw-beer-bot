import { openDb } from './db';
import { migrate } from './schema';
import { countAgentRuns, pruneAgentRuns, recordAgentRun } from './agent_runs';

function emptyDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

const FROM = '2026-12-10T23:00:00.000Z';
const TO = '2026-12-11T23:00:00.000Z';

test('migration v53 records its version and creates agent_runs', () => {
  const db = emptyDb();
  expect(db.prepare('SELECT version FROM schema_version WHERE version = 53').get()).toEqual({ version: 53 });
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'").get())
    .toEqual({ name: 'agent_runs' });
});

test('an agent name outside the list is refused by the table itself', () => {
  const db = emptyDb();
  expect(() => db.prepare("INSERT INTO agent_runs (agent, started_at) VALUES ('other', ?)").run(FROM))
    .toThrow(/CHECK constraint failed/);
});

test('recordAgentRun writes the row and returns its id', () => {
  const db = emptyDb();
  const id = recordAgentRun(db, 'claude', FROM);
  expect(db.prepare('SELECT id, agent, started_at FROM agent_runs').all())
    .toEqual([{ id, agent: 'claude', started_at: FROM }]);
});

test('countAgentRuns counts [from, to): from is in, to is out, an agent without runs is 0', () => {
  const db = emptyDb();
  recordAgentRun(db, 'claude', '2026-12-10T22:59:59.999Z');
  recordAgentRun(db, 'claude', FROM);
  recordAgentRun(db, 'claude', '2026-12-11T05:00:49.000Z');
  recordAgentRun(db, 'claude', TO);
  expect(countAgentRuns(db, FROM, TO)).toEqual({ claude: 2, agy: 0 });
});

test('countAgentRuns counts each agent separately', () => {
  const db = emptyDb();
  recordAgentRun(db, 'claude', '2026-12-11T05:00:00.000Z');
  recordAgentRun(db, 'agy', '2026-12-11T06:00:00.000Z');
  recordAgentRun(db, 'agy', '2026-12-11T07:00:00.000Z');
  expect(countAgentRuns(db, FROM, TO)).toEqual({ claude: 1, agy: 2 });
});

test('pruneAgentRuns deletes only rows strictly older than the cut', () => {
  const db = emptyDb();
  recordAgentRun(db, 'claude', '2026-09-12T22:59:59.999Z');
  recordAgentRun(db, 'agy', '2026-09-12T23:00:00.000Z');
  pruneAgentRuns(db, '2026-09-12T23:00:00.000Z');
  expect(db.prepare('SELECT agent, started_at FROM agent_runs').all())
    .toEqual([{ agent: 'agy', started_at: '2026-09-12T23:00:00.000Z' }]);
});

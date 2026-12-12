import type { DB } from './db';
import { AGENT_IDS, isAgentId, type AgentId } from '../domain/agents';

// Every started_at is written by toISOString(), so the ISO strings compare as instants.

/** One run start; returns the row id. */
export function recordAgentRun(db: DB, agent: AgentId, atIso: string): number {
  return Number(db.prepare('INSERT INTO agent_runs (agent, started_at) VALUES (?, ?)').run(agent, atIso).lastInsertRowid);
}

/** Runs started in [fromIso, toIso), per agent; an agent with none gets 0. */
export function countAgentRuns(db: DB, fromIso: string, toIso: string): Record<AgentId, number> {
  const rows = db.prepare(
    'SELECT agent, COUNT(*) AS n FROM agent_runs WHERE started_at >= ? AND started_at < ? GROUP BY agent',
  ).all(fromIso, toIso) as { agent: string; n: number }[];
  const counts = Object.fromEntries(AGENT_IDS.map((a) => [a, 0])) as Record<AgentId, number>;
  for (const r of rows) if (isAgentId(r.agent)) counts[r.agent] = r.n;
  return counts;
}

/** Deletes runs started strictly before beforeIso. */
export function pruneAgentRuns(db: DB, beforeIso: string): void {
  db.prepare('DELETE FROM agent_runs WHERE started_at < ?').run(beforeIso);
}

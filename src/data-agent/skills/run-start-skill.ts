import type pino from 'pino';
import { z } from 'zod';
import { AGENT_IDS, type AgentId } from '../../domain/agents';
import type { DB } from '../../storage/db';
import { recordAgentRun } from '../../storage/agent_runs';
import { sqliteRefusal } from './apply-skill';
import type { SkillDef, SkillOutcome } from './registry';

const Input = z.strictObject({ agent: z.enum(AGENT_IDS) });

export type RunStartInput = z.infer<typeof Input>;

export interface RunStartAnswer { runId: number; agent: AgentId; startedAt: string }

/**
 * Marks the start of one agent run (spec 2026-12-12-agent-daily-metrics-design.md): one agent_runs
 * row with the service's clock, for the daily status to count. The agent name is the caller's word:
 * both agents share one token. The same handle discipline as `apply`: the database file must still be
 * the one opened at start (checked on both sides of the open), a short-lived writable handle, closed in
 * `finally`. A database the service may not write is refused as `db_not_writable`, a locked one as
 * `busy`; any other error fails the task.
 */
export function runStartSkill(deps: {
  openWritable: () => DB;
  sameDatabase: () => boolean;
  log: pino.Logger;
  now?: () => Date;
}): SkillDef<RunStartInput> {
  const now = deps.now ?? (() => new Date());
  return {
    id: 'run-start',
    input: Input,
    maxConcurrent: 2,
    run: async ({ agent }): Promise<SkillOutcome> => {
      const refuse = (reason: 'db_not_writable' | 'busy'): SkillOutcome => {
        deps.log.warn({ reason, agent }, 'data-agent: run-start refused');
        return { kind: 'refused', reason };
      };
      if (!deps.sameDatabase()) return refuse('db_not_writable');
      const startedAt = now().toISOString();
      let db: DB | undefined;
      let runId: number;
      try {
        db = deps.openWritable();
        if (!deps.sameDatabase()) return refuse('db_not_writable');
        runId = recordAgentRun(db, agent, startedAt);
      } catch (err) {
        const reason = sqliteRefusal(err);
        if (reason === null) throw err;
        return refuse(reason === 'busy' ? 'busy' : 'db_not_writable');
      } finally {
        try { db?.close(); } catch (err) { deps.log.warn({ err, agent }, 'data-agent: run-start could not close its handle'); }
      }
      deps.log.info({ agent, runId }, 'data-agent: run-start recorded a run');
      const value: RunStartAnswer = { runId, agent, startedAt };
      return {
        kind: 'completed',
        parts: [{ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' }],
      };
    },
  };
}

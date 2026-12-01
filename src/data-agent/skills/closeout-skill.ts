import { z } from 'zod';
import { inspectOrphanIssue } from '../../jobs/orphan-closeout';
import type { DB } from '../../storage/db';
import type { SkillDef } from './registry';

const Input = z.strictObject({ issue: z.number().int().positive() });

/**
 * Whether every row of an orphan-triage issue is resolved: `inspectOrphanIssue`'s report, unchanged,
 * in one data part. A few short synchronous reads; it writes nothing and does not call GitHub.
 */
export function closeoutSkill(deps: { db: DB }): SkillDef<{ issue: number }> {
  return {
    id: 'closeout',
    input: Input,
    maxConcurrent: 4,
    run: async (input) => ({
      kind: 'completed',
      parts: [{
        content: { $case: 'data', value: inspectOrphanIssue(deps.db, input.issue) },
        metadata: undefined, filename: '', mediaType: 'application/json',
      }],
    }),
  };
}

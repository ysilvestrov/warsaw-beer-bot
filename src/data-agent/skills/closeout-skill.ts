import { z } from 'zod';
import { inspectOrphanIssue } from '../../jobs/orphan-closeout';
import type { DB } from '../../storage/db';
import type { DeployedRevision } from '../../release/deployed-revision';
import type { SkillDef } from './registry';

const Input = z.strictObject({ issue: z.number().int().positive() });

/**
 * Whether every row of an orphan-triage issue is resolved: `inspectOrphanIssue`'s report, unchanged,
 * in one data part, plus `codeRevision`: the commit this service's dist/ was built from (null when
 * unknown), so the caller can tell whether the fix it is closing on is the code that answered.
 * A few short synchronous reads; it writes nothing and does not call GitHub.
 */
export function closeoutSkill(deps: { db: DB; codeRevision: DeployedRevision }): SkillDef<{ issue: number }> {
  return {
    id: 'closeout',
    input: Input,
    maxConcurrent: 4,
    run: async (input) => ({
      kind: 'completed',
      parts: [{
        content: { $case: 'data', value: { ...inspectOrphanIssue(deps.db, input.issue), codeRevision: deps.codeRevision } },
        metadata: undefined, filename: '', mediaType: 'application/json',
      }],
    }),
  };
}

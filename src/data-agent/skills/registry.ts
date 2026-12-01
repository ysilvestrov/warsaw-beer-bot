import type { Part } from '@a2a-js/sdk';
import type pino from 'pino';
import type { z } from 'zod';
import type { RefusalReason } from './refusal';

export type SkillPart = Part;
export type SkillOutcome = { kind: 'completed'; parts: SkillPart[] } | { kind: 'refused'; reason: RefusalReason };

export interface SkillContext { log: pino.Logger }

export interface SkillDef<I> {
  id: string;
  /** Validated against the request object without its `skill` key. */
  input: z.ZodType<I>;
  /** Calls admitted at once; one more is refused as `busy`, never queued. */
  maxConcurrent: number;
  run(input: I, ctx: SkillContext): Promise<SkillOutcome>;
}

/** Called once a call has passed validation and admission, right before `run`. */
export interface DispatchHooks { onStart?: (id: string) => void }

export interface SkillRegistry {
  ids(): string[];
  dispatch(
    request: Record<string, unknown>, ctx: SkillContext, hooks?: DispatchHooks,
  ): Promise<SkillOutcome | { kind: 'unknown' }>;
}

// `any`: SkillDef<I> is invariant in I (schema output and run input), so a list of differently
// typed skills has no narrower common type.
export function createSkillRegistry(defs: SkillDef<any>[]): SkillRegistry {
  // A Map, not an object: `constructor` or `__proto__` must never resolve to a skill.
  const byId = new Map<string, SkillDef<any>>();
  for (const def of defs) {
    // The server's `skill failed: unknown` fallback must only ever mean "no skill was named".
    if (def.id === 'unknown') throw new Error('skill registry: reserved id unknown');
    if (byId.has(def.id)) throw new Error(`skill registry: duplicate id ${def.id}`);
    if (!Number.isInteger(def.maxConcurrent) || def.maxConcurrent < 1) {
      throw new Error(`skill registry: maxConcurrent must be a positive integer for ${def.id}`);
    }
    byId.set(def.id, def);
  }
  const running = new Map<string, number>();

  return {
    ids: () => [...byId.keys()],
    // Everything up to `run` is synchronous, so admission is decided before any other call
    // can interleave.
    async dispatch(request, ctx, hooks = {}) {
      const def = typeof request.skill === 'string' ? byId.get(request.skill) : undefined;
      if (def === undefined) return { kind: 'unknown' };
      const { skill: _skill, ...rest } = request;
      let parsed: ReturnType<typeof def.input.safeParse>;
      try {
        parsed = def.input.safeParse(rest);
      } catch (err) {
        // A throwing refine or transform is a defect of the schema, but the caller still only
        // learns that its input was not accepted; the error goes to the log.
        ctx.log.warn({ skill: def.id, err }, 'data-agent: skill input check threw');
        return { kind: 'refused', reason: 'invalid_input' };
      }
      if (!parsed.success) {
        // The zod issues may quote the caller's input: they go to the log only.
        ctx.log.warn({ skill: def.id, issues: parsed.error.issues }, 'data-agent: invalid skill input');
        return { kind: 'refused', reason: 'invalid_input' };
      }
      const active = running.get(def.id) ?? 0;
      if (active >= def.maxConcurrent) return { kind: 'refused', reason: 'busy' };
      running.set(def.id, active + 1);
      try {
        hooks.onStart?.(def.id);
        return await def.run(parsed.data, ctx);
      } finally {
        running.set(def.id, (running.get(def.id) ?? 1) - 1);
      }
    },
  };
}

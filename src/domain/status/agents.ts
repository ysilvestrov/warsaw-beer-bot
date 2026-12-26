import { AGENT_IDS, AGENT_LABEL, type AgentId } from '../agents';
import type { AgentsInputs, Evaluation, FactoryGithub } from './types';

// The «Агенти» subsystem and section of the daily status (spec 2026-12-12-agent-daily-metrics-design.md).

/** Ukrainian plural: forms for 1, for 2–4, for 5+ (11–14 take the third). */
export function pluralUk(n: number, forms: readonly [string, string, string]): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
}

const SPECS = ['специфікація', 'специфікації', 'специфікацій'] as const;
const DECISIONS = ['рішення', 'рішення', 'рішень'] as const;

/** One line per agent, in AGENT_IDS order. */
export function agentLines(a: AgentsInputs, tracked: readonly AgentId[]): string[] {
  return AGENT_IDS.map((agent) => {
    const runs = !tracked.includes(agent) ? 'runs не відстежуються'
      : a.runs.ok ? `${a.runs.value[agent]} ${a.runs.value[agent] === 1 ? 'run' : 'runs'}` : 'runs — нема даних';
    if (!a.github.ok) return `${AGENT_LABEL[agent]}: PR — нема даних (${runs})`;
    const c = a.github.value[agent];
    return `${AGENT_LABEL[agent]}: ${c.specs} ${pluralUk(c.specs, SPECS)}, ${c.prs} PR, `
      + `${c.decisions} ${pluralUk(c.decisions, DECISIONS)}, ${c.closed} issue closed (${runs})`;
  });
}

/** 🟡 for a tracked agent with no run in the day, and for either source unread; never 🔴. */
export function evaluateAgents(a: AgentsInputs, tracked: readonly AgentId[], factory: FactoryGithub): Evaluation {
  const reasons = [
    ...(a.runs.ok
      ? AGENT_IDS.filter((agent) => tracked.includes(agent) && a.runs.ok && a.runs.value[agent] === 0)
        .map((agent) => `${AGENT_LABEL[agent]}: 0 runs за добу`)
      : [`нема даних: прогони — ${a.runs.reason}`]),
    ...(a.github.ok ? [] : [`нема даних: GitHub — ${a.github.reason}`]),
    ...(factory.openIssues.ok ? [] : [`нема даних: відкриті issue — ${factory.openIssues.reason}`]),
    ...(factory.waiting.ok ? [] : [`нема даних: черга на тебе — ${factory.waiting.reason}`]),
  ];
  return { subsystem: 'agents', colour: reasons.length === 0 ? 'green' : 'yellow', reasons };
}

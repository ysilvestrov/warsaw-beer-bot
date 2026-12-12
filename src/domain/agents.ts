// The agents that work orphan-triage issues (spec 2026-12-12-agent-daily-metrics-design.md).
// The order is the order of the daily status lines.
export const AGENT_IDS = ['claude', 'agy'] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const AGENT_LABEL: Record<AgentId, string> = { claude: 'Claude', agy: 'AGY' };

export const isAgentId = (v: string): v is AgentId => (AGENT_IDS as readonly string[]).includes(v);

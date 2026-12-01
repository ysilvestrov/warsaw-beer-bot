import { z } from 'zod';

// The data-agent's own, narrow environment. It deliberately does not reuse the bot's loadEnv:
// that one requires the Telegram token and the bot's other keys, none of which belong here.
const Schema = z.object({
  DATA_AGENT_TOKEN: z.string().min(32),
  DATA_AGENT_PORT: z.coerce.number().int().positive().max(65535).default(3100),
  DATA_AGENT_PUBLIC_URL: z.string().url().refine((u) => !u.endsWith('/'), 'no trailing slash'),
  DATA_AGENT_STATE_DIR: z.string().min(1).default('/var/lib/wbb-data-agent'),
  DATABASE_PATH: z.string().min(1),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
});

export type DataAgentEnv = z.infer<typeof Schema>;

export function loadDataAgentEnv(source: NodeJS.ProcessEnv = process.env): DataAgentEnv {
  return Schema.parse(source);
}

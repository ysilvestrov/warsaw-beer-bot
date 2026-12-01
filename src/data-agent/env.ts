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
  // Untappd search, the same three keys the bot reads; all optional, as there.
  WEBSHARE_PROXY: z.string().optional(),
  UNTAPPD_ALGOLIA_APP_ID: z.string().optional(),
  UNTAPPD_ALGOLIA_SEARCH_KEY: z.string().optional(),
  // The gate's own limits. The daily limit counts gate calls (search or hydrate) per UTC day; each
  // may issue up to two HTTP requests to Algolia (direct, then via the proxy on a 401/403). The
  // pause is the least time between the end of one gate call and the start of the next.
  DATA_AGENT_SEARCH_DAILY_LIMIT: z.coerce.number().int().min(1).max(5000).default(300),
  DATA_AGENT_SEARCH_PAUSE_MS: z.coerce.number().int().min(0).max(10000).default(500),
});

export type DataAgentEnv = z.infer<typeof Schema>;

export function loadDataAgentEnv(source: NodeJS.ProcessEnv = process.env): DataAgentEnv {
  return Schema.parse(source);
}

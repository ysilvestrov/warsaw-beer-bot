import { z } from 'zod';

// `?` and `#` are checked on the text: an empty query or fragment parses to '' but still swallows a
// path appended after it. A pathname of '/' is what both `https://h` and `https://h/` parse to.
function isBareOrigin(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const u = new URL(text);
  return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === ''
    && u.pathname === '/' && !text.includes('?') && !text.includes('#');
}

// The data-agent's own, narrow environment. It deliberately does not reuse the bot's loadEnv:
// that one requires the Telegram token and the bot's other keys, none of which belong here.
const Schema = z.object({
  DATA_AGENT_TOKEN: z.string().min(32),
  DATA_AGENT_PORT: z.coerce.number().int().positive().max(65535).default(3100),
  // Published by the unauthenticated card, with the endpoint paths appended: a credential would leak
  // and a query or fragment would swallow the appended path. The message never repeats the value.
  DATA_AGENT_PUBLIC_URL: z.string().url()
    .refine(isBareOrigin, 'must be an http or https origin: no username or password, path, query or fragment')
    .refine((u) => !u.endsWith('/'), 'no trailing slash'),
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
  // Of the daily limit, the slots only `adjudicate` may take; it must leave `search` at least one.
  DATA_AGENT_ADJUDICATE_RESERVE: z.coerce.number().int().min(0).default(90),
  // What `adjudicate` budgets for one row up front (a row measured 2-8 gate calls).
  DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: z.coerce.number().int().min(1).max(50).default(8),
  // A snapshot younger than this is handed out again instead of rebuilt (a build costs ~5 s and a
  // read transaction on the live database); 0 turns reuse off.
  DATA_AGENT_SNAPSHOT_REUSE_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
}).superRefine((env, ctx) => {
  if (env.DATA_AGENT_ADJUDICATE_RESERVE >= env.DATA_AGENT_SEARCH_DAILY_LIMIT) {
    ctx.addIssue({
      code: 'custom', path: ['DATA_AGENT_ADJUDICATE_RESERVE'],
      message: 'must be less than DATA_AGENT_SEARCH_DAILY_LIMIT',
    });
  }
// Only over keys that parsed: a limit already refused (say 0) must not add a second issue here.
}, { when: (payload) => payload.issues.length === 0 });

export type DataAgentEnv = z.infer<typeof Schema>;

/** The keys the schema reads, for checks that another file (deploy/data-agent.env.example) names them all. */
export const DATA_AGENT_ENV_KEYS: readonly string[] = Object.keys(Schema.shape);

export function loadDataAgentEnv(source: NodeJS.ProcessEnv = process.env): DataAgentEnv {
  return Schema.parse(source);
}

import { DATA_AGENT_ENV_KEYS, loadDataAgentEnv } from './env';

const base = {
  DATA_AGENT_TOKEN: 'a'.repeat(32),
  DATA_AGENT_PUBLIC_URL: 'https://data-agent.example.org',
  DATABASE_PATH: '/var/lib/warsaw-beer-bot/bot.db',
};

function failingPaths(env: NodeJS.ProcessEnv) {
  return expect(() => loadDataAgentEnv(env));
}

const issueAt = (field: string) =>
  expect.objectContaining({ issues: [expect.objectContaining({ path: [field] })] });

// The one pin of the key list, in schema order. deploy/data-agent.env.example is compared against
// DATA_AGENT_ENV_KEYS (scripts/data-agent-env-example.test.ts), never against a copy of this list.
test('the schema reads exactly these fourteen keys', () => {
  expect(DATA_AGENT_ENV_KEYS).toEqual([
    'DATA_AGENT_TOKEN', 'DATA_AGENT_PORT', 'DATA_AGENT_PUBLIC_URL', 'DATA_AGENT_STATE_DIR', 'DATABASE_PATH', 'LOG_LEVEL',
    'WEBSHARE_PROXY', 'UNTAPPD_ALGOLIA_APP_ID', 'UNTAPPD_ALGOLIA_SEARCH_KEY',
    'DATA_AGENT_SEARCH_DAILY_LIMIT', 'DATA_AGENT_SEARCH_PAUSE_MS', 'DATA_AGENT_ADJUDICATE_RESERVE',
    'DATA_AGENT_ADJUDICATE_CALLS_PER_ROW', 'DATA_AGENT_SNAPSHOT_REUSE_SECONDS',
  ]);
});

test('fills in the defaults', () => {
  expect(loadDataAgentEnv(base)).toEqual({
    ...base, DATA_AGENT_PORT: 3100, DATA_AGENT_STATE_DIR: '/var/lib/wbb-data-agent', LOG_LEVEL: 'info',
    DATA_AGENT_SEARCH_DAILY_LIMIT: 300, DATA_AGENT_SEARCH_PAUSE_MS: 500,
    DATA_AGENT_ADJUDICATE_RESERVE: 90, DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: 8,
    DATA_AGENT_SNAPSHOT_REUSE_SECONDS: 300,
  });
});

test('does not carry the bot\'s own keys even when the environment holds them', () => {
  const result = loadDataAgentEnv({
    ...base, TELEGRAM_BOT_TOKEN: 'bot-secret', OSRM_BASE_URL: 'http://osrm', NOMINATIM_USER_AGENT: 'agent',
    UNTAPPD_COOKIE: 'cookie-secret',
  });
  expect({
    telegram: Object.hasOwn(result, 'TELEGRAM_BOT_TOKEN'),
    osrm: Object.hasOwn(result, 'OSRM_BASE_URL'),
    nominatim: Object.hasOwn(result, 'NOMINATIM_USER_AGENT'),
    untappd: Object.hasOwn(result, 'UNTAPPD_COOKIE'),
  }).toEqual({ telegram: false, osrm: false, nominatim: false, untappd: false });
});

test('carries the three search keys when they are set', () => {
  const result = loadDataAgentEnv({
    ...base, WEBSHARE_PROXY: 'http://user:pass@proxy:80', UNTAPPD_ALGOLIA_APP_ID: 'APPID123', UNTAPPD_ALGOLIA_SEARCH_KEY: 'abcdef0123456789',
  });
  expect({
    proxy: result.WEBSHARE_PROXY, appId: result.UNTAPPD_ALGOLIA_APP_ID, key: result.UNTAPPD_ALGOLIA_SEARCH_KEY,
  }).toEqual({ proxy: 'http://user:pass@proxy:80', appId: 'APPID123', key: 'abcdef0123456789' });
});

// With no reserve: the default reserve (90) must stay below the limit.
test.each([['1', 1], ['5000', 5000]])('DATA_AGENT_SEARCH_DAILY_LIMIT=%s is accepted', (value, parsed) => {
  const env = loadDataAgentEnv({ ...base, DATA_AGENT_SEARCH_DAILY_LIMIT: value, DATA_AGENT_ADJUDICATE_RESERVE: '0' });
  expect(env.DATA_AGENT_SEARCH_DAILY_LIMIT).toBe(parsed);
});

test.each(['0', '5001', '2.5', 'many'])('DATA_AGENT_SEARCH_DAILY_LIMIT=%s is refused', (value) => {
  failingPaths({ ...base, DATA_AGENT_SEARCH_DAILY_LIMIT: value }).toThrow(issueAt('DATA_AGENT_SEARCH_DAILY_LIMIT'));
});

test.each([['0', 0], ['10000', 10000]])('DATA_AGENT_SEARCH_PAUSE_MS=%s is accepted', (value, parsed) => {
  expect(loadDataAgentEnv({ ...base, DATA_AGENT_SEARCH_PAUSE_MS: value }).DATA_AGENT_SEARCH_PAUSE_MS).toBe(parsed);
});

test.each(['-1', '10001', '1.5'])('DATA_AGENT_SEARCH_PAUSE_MS=%s is refused', (value) => {
  failingPaths({ ...base, DATA_AGENT_SEARCH_PAUSE_MS: value }).toThrow(issueAt('DATA_AGENT_SEARCH_PAUSE_MS'));
});

test('a reserve equal to the daily limit is refused, at the reserve\'s path', () => {
  failingPaths({ ...base, DATA_AGENT_SEARCH_DAILY_LIMIT: '50', DATA_AGENT_ADJUDICATE_RESERVE: '50' })
    .toThrow(issueAt('DATA_AGENT_ADJUDICATE_RESERVE'));
});

test('the default reserve over a daily limit below it is refused, at the reserve\'s path', () => {
  failingPaths({ ...base, DATA_AGENT_SEARCH_DAILY_LIMIT: '90' }).toThrow(issueAt('DATA_AGENT_ADJUDICATE_RESERVE'));
});

test.each([['49', 49], ['0', 0]])('DATA_AGENT_ADJUDICATE_RESERVE=%s under a daily limit of 50 is accepted', (value, parsed) => {
  const env = loadDataAgentEnv({ ...base, DATA_AGENT_SEARCH_DAILY_LIMIT: '50', DATA_AGENT_ADJUDICATE_RESERVE: value });
  expect(env.DATA_AGENT_ADJUDICATE_RESERVE).toBe(parsed);
});

test.each(['-1', '2.5', 'many'])('DATA_AGENT_ADJUDICATE_RESERVE=%s is refused', (value) => {
  failingPaths({ ...base, DATA_AGENT_ADJUDICATE_RESERVE: value }).toThrow(issueAt('DATA_AGENT_ADJUDICATE_RESERVE'));
});

test.each([['1', 1], ['50', 50]])('DATA_AGENT_ADJUDICATE_CALLS_PER_ROW=%s is accepted', (value, parsed) => {
  expect(loadDataAgentEnv({ ...base, DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: value }).DATA_AGENT_ADJUDICATE_CALLS_PER_ROW).toBe(parsed);
});

test.each(['0', '51', '1.5'])('DATA_AGENT_ADJUDICATE_CALLS_PER_ROW=%s is refused', (value) => {
  failingPaths({ ...base, DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: value }).toThrow(issueAt('DATA_AGENT_ADJUDICATE_CALLS_PER_ROW'));
});

test.each([['0', 0], ['3600', 3600]])('DATA_AGENT_SNAPSHOT_REUSE_SECONDS=%s is accepted', (value, parsed) => {
  expect(loadDataAgentEnv({ ...base, DATA_AGENT_SNAPSHOT_REUSE_SECONDS: value }).DATA_AGENT_SNAPSHOT_REUSE_SECONDS).toBe(parsed);
});

test.each(['-1', '3601', '1.5', 'soon'])('DATA_AGENT_SNAPSHOT_REUSE_SECONDS=%s is refused', (value) => {
  failingPaths({ ...base, DATA_AGENT_SNAPSHOT_REUSE_SECONDS: value }).toThrow(issueAt('DATA_AGENT_SNAPSHOT_REUSE_SECONDS'));
});

test('accepts the highest port number', () => {
  expect(loadDataAgentEnv({ ...base, DATA_AGENT_PORT: '65535' }).DATA_AGENT_PORT).toBe(65535);
});

test('refuses a port above 65535', () => {
  failingPaths({ ...base, DATA_AGENT_PORT: '65536' }).toThrow(issueAt('DATA_AGENT_PORT'));
});

test('refuses a token shorter than 32 characters', () => {
  failingPaths({ ...base, DATA_AGENT_TOKEN: 'a'.repeat(31) }).toThrow(issueAt('DATA_AGENT_TOKEN'));
});

test('accepts a token of exactly 32 characters', () => {
  expect(loadDataAgentEnv({ ...base, DATA_AGENT_TOKEN: 'b'.repeat(32) }).DATA_AGENT_TOKEN).toBe('b'.repeat(32));
});

test('refuses a missing token', () => {
  failingPaths({ DATA_AGENT_PUBLIC_URL: base.DATA_AGENT_PUBLIC_URL, DATABASE_PATH: base.DATABASE_PATH })
    .toThrow(issueAt('DATA_AGENT_TOKEN'));
});

test('refuses a public URL with a trailing slash', () => {
  failingPaths({ ...base, DATA_AGENT_PUBLIC_URL: 'https://data-agent.example.org/' })
    .toThrow(issueAt('DATA_AGENT_PUBLIC_URL'));
});

const URL_RULE = 'must be an http or https origin: no username or password, path, query or fragment';

// The card publishes this value unauthenticated and the endpoints are appended to it: a credential
// would leak, and a query or fragment would swallow the appended path. The refusal names the rule,
// never the value.
test.each([
  ['a username and password', 'https://admin:hunter2-secret@data-agent.example.org'],
  ['a username alone', 'https://hunter2-secret@data-agent.example.org'],
  ['a query', 'https://data-agent.example.org?hunter2-secret=eu'],
  ['an empty query', 'https://data-agent.example.org?'],
  ['a fragment', 'https://data-agent.example.org#hunter2-secret'],
  ['a path', 'https://data-agent.example.org/hunter2-secret'],
  ['another scheme', 'ftp://data-agent.example.org'],
])('refuses a public URL with %s, naming the rule and not the value', (_what, url) => {
  const load = () => loadDataAgentEnv({ ...base, DATA_AGENT_PUBLIC_URL: url });
  expect(load).toThrow(URL_RULE);
  expect(load).not.toThrow('hunter2-secret');
});

test.each(['https://data-agent.example.org', 'http://127.0.0.1:3100', 'https://data-agent.example.org:8443'])(
  'accepts the origin %s',
  (url) => {
    expect(loadDataAgentEnv({ ...base, DATA_AGENT_PUBLIC_URL: url }).DATA_AGENT_PUBLIC_URL).toBe(url);
  },
);

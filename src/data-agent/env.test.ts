import { loadDataAgentEnv } from './env';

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

test('fills in the defaults', () => {
  expect(loadDataAgentEnv(base)).toEqual({
    ...base, DATA_AGENT_PORT: 3100, DATA_AGENT_STATE_DIR: '/var/lib/wbb-data-agent', LOG_LEVEL: 'info',
  });
});

test('does not carry the bot\'s own keys even when the environment holds them', () => {
  const result = loadDataAgentEnv({
    ...base, TELEGRAM_BOT_TOKEN: 'bot-secret', WEBSHARE_PROXY: 'http://proxy', UNTAPPD_COOKIE: 'cookie-secret',
  });
  expect({
    telegram: Object.hasOwn(result, 'TELEGRAM_BOT_TOKEN'),
    webshare: Object.hasOwn(result, 'WEBSHARE_PROXY'),
    untappd: Object.hasOwn(result, 'UNTAPPD_COOKIE'),
  }).toEqual({ telegram: false, webshare: false, untappd: false });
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

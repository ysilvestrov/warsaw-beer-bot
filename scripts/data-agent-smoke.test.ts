import { makeTempDirectory } from './test-temp';
import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * scripts/data-agent-smoke.sh cannot run in the gate (it needs the installed service, sudo and the
 * tunnel), so it runs here against stubs on PATH (systemctl, pgrep, sudo, curl, npm, sqlite3) and a
 * fixture host root (WBB_HOST_ROOT): which lines it prints, its exit code, that one failing check
 * does not stop the rest, that the token reaches the CLI only through the environment and never
 * the output, that it asks systemctl nothing but is-active, and that a plain run spends nothing.
 */
const SCRIPT = resolve(__dirname, 'data-agent-smoke.sh');
const TOKEN = 'f'.repeat(64);
const PUBLIC = 'https://agent.example.test';
const ENV_TEXT = `DATA_AGENT_TOKEN=${TOKEN}\nDATA_AGENT_PUBLIC_URL="${PUBLIC}"\nDATA_AGENT_PORT=3111\nDATABASE_PATH=/var/lib/warsaw-beer-bot/bot.db\n`;

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Rig { root: string; bin: string; tmp: string; log: string }

function rig(envText: string = ENV_TEXT): Rig {
  const root = makeTempDirectory('wbb-smoke-root-');
  const bin = makeTempDirectory('wbb-smoke-bin-');
  const tmp = makeTempDirectory('wbb-smoke-tmp-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  mkdirSync(join(root, 'etc/wbb-data-agent'), { recursive: true });
  writeFileSync(join(root, 'etc/wbb-data-agent/data-agent.env'), envText);
  mkdirSync(join(root, 'var/lib/warsaw-beer-bot'), { recursive: true });
  writeFileSync(join(root, 'var/lib/warsaw-beer-bot/bot.db'), 'db');
  chmodSync(join(root, 'var/lib/warsaw-beer-bot/bot.db'), 0o444);
  mkdirSync(join(root, 'var/lib/wbb-data-agent/verdicts'), { recursive: true });

  executable(join(bin, 'systemctl'), 'echo "systemctl $*" >> "$CALL_LOG"\nexit "$UNIT_ACTIVE_EXIT"');
  executable(join(bin, 'pgrep'), 'echo 1');
  executable(join(bin, 'id'), 'echo "id $*" >> "$CALL_LOG"\nexit "${ID_EXIT:-0}"');
  // Logs its argv with the fixture root taken off, so the log shows the host paths the script names.
  executable(join(bin, 'sudo'), [
    'echo "sudo ${*//$WBB_HOST_ROOT/}" >> "$CALL_LOG"',
    'if [ "$1" = -n ]; then shift; [ "${SUDO_NEEDS_PASSWORD:-0}" = 1 ] && exit 1; fi',
    'if [ "$1" = -u ]; then shift 2; fi',
    'exec "$@"',
  ].join('\n'));
  executable(join(bin, 'sqlite3'), 'echo beers');
  executable(join(bin, 'curl'), [
    'url=${!#}',
    'case " $* " in',
    '  *" -w "*)',
    '    case "$url" in',
    '      http://127.0.0.1:3111/healthz) echo -n "$LOCAL_HEALTHZ" ;;',
    '      http://127.0.0.1:3111/a2a/jsonrpc) echo -n 401 ;;',
    `      ${PUBLIC}/healthz) echo -n 200 ;;`,
    '      *) echo -n 000 ;;',
    '    esac ;;',
    '  *) echo \'{"skills":[{"id":"snapshot"},{"id":"search"},{"id":"closeout"},{"id":"adjudicate"}]}\' ;;',
    'esac',
  ].join('\n'));
  executable(join(bin, 'npm'), [
    'token=mismatch; [ "${DATA_AGENT_TOKEN:-}" = "$EXPECTED_TOKEN" ] && token=match',
    'echo "npm $3 $5 url=${DATA_AGENT_URL:-} token=$token" >> "$CALL_LOG"',
    'state="$WBB_HOST_ROOT/var/lib/wbb-data-agent"',
    'case "$3 $5" in',
    '  "data-agent snapshot") echo db > "$7"; echo \'{"bytes":3}\' ;;',
    '  "data-agent search")',
    '    step=$SEARCH_STEP; [ "$step" = bad ] && step=1',
    '    n=$(( $(cat "$state/.n" 2>/dev/null || echo 0) + step )); echo "$n" > "$state/.n"',
    '    if [ "$SEARCH_STEP" = bad ]; then search=\'"1+1"\'; else search=$n; fi',
    '    printf \'{"day":"%s","used":{"search":%s,"adjudicate":0}}\' "$(date -u +%F)" "$search" > "$state/search-budget.json"',
    '    echo \'{"results":[{"bid":4473}]}\' ;;',
    '  "data-agent hydrate") echo \'{"beers":[]}\' ;;',
    '  "data-agent closeout") echo \'{"issue":42}\' ;;',
    '  "data-agent adjudicate")',
    '    case " $* " in',
    '      *" --after-beer-id 999999999 "*) echo \'{"rowsTotal":0,"verdictId":null}\' ;;',
    '      *) echo x > "$state/verdicts/v-1.json"; chmod 600 "$state/verdicts/v-1.json"; echo \'{"rowsTotal":3,"verdictId":"v-1"}\' ;;',
    '    esac ;;',
    '  "replay:links --snapshot") echo \'{"counts":{"replayed":12}}\' ;;',
    'esac',
  ].join('\n'));
  return { root, bin, tmp, log };
}

interface SmokeStub { localHealthz?: string; searchStep?: number | 'bad'; unitActive?: boolean; sudoNeedsPassword?: boolean; userMissing?: boolean; terminal?: boolean; script?: string }

function smoke(r: Rig, args: string[] = [], stub: SmokeStub = {}) {
  if (stub.terminal) writeFileSync(join(r.root, '.stdin-tty'), '');
  const res = spawnSync('bash', [stub.script ?? SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${r.bin}:${process.env.PATH ?? ''}`,
      TMPDIR: r.tmp,
      WBB_HOST_ROOT: r.root,
      CALL_LOG: r.log,
      EXPECTED_TOKEN: TOKEN,
      LOCAL_HEALTHZ: stub.localHealthz ?? '200',
      UNIT_ACTIVE_EXIT: stub.unitActive ?? true ? '0' : '3',
      SEARCH_STEP: String(stub.searchStep ?? 1),
      ID_EXIT: stub.userMissing ? '1' : '0',
      SUDO_NEEDS_PASSWORD: stub.sudoNeedsPassword ? '1' : '0',
      // The operator's own shell may carry these; the stubs must see only what the script sets.
      DATA_AGENT_URL: '',
      DATA_AGENT_TOKEN: '',
    },
  });
  const calls = readFileSync(r.log, 'utf8').split('\n').filter((l) => l !== '');
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, calls };
}

const TAIL = (r: Rig) => [
  'not checked here (it would need the bot stopped): the data-agent starting while the bot is stopped.',
  '  In a maintenance window: sudo systemctl stop warsaw-beer-bot; sudo systemctl restart wbb-data-agent;',
  '  systemctl is-active wbb-data-agent; curl -s http://127.0.0.1:3111/healthz; sudo systemctl start warsaw-beer-bot',
  `temporary files (left in place): ${join(r.tmp, readdirSync(r.tmp)[0])}`,
];

const BASE_OK = [
  'ok   unit-active',
  'ok   single-instance',
  'ok   env-file',
  'ok   healthz',
  'ok   auth-required',
  'ok   agent-card',
  'ok   bot-db-read-only',
  'ok   public-url',
  'ok   snapshot',
  'ok   snapshot-tables',
  'ok   replay-links',
];

const SKIPPED = {
  search: 'skip search-budget (run with --with-search; spends one search slot)',
  hydrate: 'skip hydrate (run with --with-search --with-hydrate; spends one more search slot)',
  closeout: 'skip closeout (run with --issue <n>)',
  empty: 'skip adjudicate-empty (run with --issue <n>; spends nothing)',
  adjudicate: 'skip adjudicate (run with --adjudicate --issue <n>; spends budget, leaves a verdict file)',
};
const ALL_SKIPPED = [SKIPPED.search, SKIPPED.hydrate, SKIPPED.closeout, SKIPPED.empty, SKIPPED.adjudicate];

const lines = (text: string) => text.split('\n').slice(0, -1);

describe('scripts/data-agent-smoke.sh', () => {
  test('a plain run: the ok lines, every spending check skipped, no search, exit 0', () => {
    const r = rig();
    const res = smoke(r);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(lines(res.stdout)).toEqual([...BASE_OK, ...ALL_SKIPPED, ...TAIL(r), 'all checks passed']);
    expect(res.calls.filter((c) => c.startsWith('npm data-agent'))).toEqual([`npm data-agent snapshot url=${PUBLIC} token=match`]);
  });

  test('with --with-search, --issue, --with-hydrate and --adjudicate every optional check runs, after the spending note', () => {
    const r = rig();
    const res = smoke(r, ['--with-search', '--issue', '42', '--with-hydrate', '--adjudicate']);
    expect(res.code).toBe(0);
    expect(lines(res.stdout)).toEqual([
      ...BASE_OK,
      'ok   search-budget',
      'ok   hydrate',
      'ok   closeout',
      'ok   adjudicate-empty',
      'note: --adjudicate runs one real adjudicate page for issue #42: it SPENDS search budget and leaves a verdict file a human must apply or discard',
      '     verdict file: /var/lib/wbb-data-agent/verdicts/v-1.json — a human must now apply it or discard it (docs/data-agent.md)',
      'ok   adjudicate',
      ...TAIL(r),
      'all checks passed',
    ]);
  });

  test('a failing healthz is one FAIL line; every later check still runs; exit 1', () => {
    const r = rig();
    const res = smoke(r, [], { localHealthz: '500' });
    expect(res.code).toBe(1);
    expect(lines(res.stdout)).toEqual([
      'ok   unit-active',
      'ok   single-instance',
      'ok   env-file',
      'FAIL healthz: GET http://127.0.0.1:3111/healthz answered \'500\', expected 200',
      ...BASE_OK.slice(4),
      ...ALL_SKIPPED,
      ...TAIL(r),
      '1 check(s) failed',
    ]);
  });

  test('an inactive unit fails with the status hint and names the entry-point condition', () => {
    const res = smoke(rig(), [], { unitActive: false });
    expect(res.code).toBe(1);
    expect(lines(res.stdout)[0]).toBe('FAIL unit-active: wbb-data-agent is not active — see: systemctl status wbb-data-agent '
      + '(a start skipped on ConditionPathExists=/opt/warsaw-beer-bot/dist/data-agent/index.js means the code is not deployed; '
      + '"start-limit-hit" means it crashed 5 times in 300 s) and journalctl -u wbb-data-agent -n 50');
  });

  test('a search that moves used.search by 2 fails the budget check with both counts', () => {
    const r = rig();
    const res = smoke(r, ['--with-search'], { searchStep: 2 });
    expect(res.code).toBe(1);
    expect(lines(res.stdout)[11]).toBe(
      'FAIL search-budget: used.search went 0 -> 2, expected +1 (if this ran across UTC midnight, run it again)');
  });

  test('a budget count that is not a plain number fails the check as a shape error, never evaluated', () => {
    const r = rig();
    const res = smoke(r, ['--with-search'], { searchStep: 'bad' });
    expect(res.code).toBe(1);
    expect(lines(res.stdout)[11]).toBe('FAIL search-budget: budget file is not in the expected shape');
  });

  test('reads the token as the service user with exactly `cat` of the env file', () => {
    const res = smoke(rig());
    expect(res.calls.filter((c) => c.includes('data-agent.env'))).toEqual(['sudo -u wbb-data-agent cat /etc/wbb-data-agent/data-agent.env']);
  });

  test('parses CRLF, whitespace, quotes and comments in the env file', () => {
    const r = rig([
      '# a comment: DATA_AGENT_PORT=1',
      '',
      `  DATA_AGENT_TOKEN = '${TOKEN}'  \r`,
      `DATA_AGENT_PUBLIC_URL="${PUBLIC}"\r`,
      'DATA_AGENT_PORT=3111',
    ].join('\n'));
    const res = smoke(r);
    expect(res.code).toBe(0);
    expect(res.calls.filter((c) => c.startsWith('npm data-agent'))).toEqual([`npm data-agent snapshot url=${PUBLIC} token=match`]);
  });

  test('an `export KEY=` line does not count as KEY: systemd would not read it either', () => {
    const res = smoke(rig(`export DATA_AGENT_TOKEN=${TOKEN}\nDATA_AGENT_PUBLIC_URL=${PUBLIC}\nDATA_AGENT_PORT=3111\n`));
    expect(lines(res.stdout)[2]).toBe('FAIL env-file: DATA_AGENT_TOKEN is absent from /etc/wbb-data-agent/data-agent.env');
  });

  test('takes the database and state directory from the env file when it sets them', () => {
    const r = rig(`${ENV_TEXT}DATABASE_PATH=/srv/other/bot.db\nDATA_AGENT_STATE_DIR=/srv/agent-state\n`);
    mkdirSync(join(r.root, 'srv/other'), { recursive: true });
    writeFileSync(join(r.root, 'srv/other/bot.db'), 'db');
    chmodSync(join(r.root, 'srv/other/bot.db'), 0o444);
    mkdirSync(join(r.root, 'srv/agent-state'), { recursive: true });
    const res = smoke(r, ['--issue', '42']);
    expect(res.calls.filter((c) => c.includes('bot.db') || c.includes('agent-state'))).toEqual([
      'sudo -u wbb-data-agent test -r /srv/other/bot.db',
      'sudo -u wbb-data-agent test -w /srv/other/bot.db',
      'sudo -u wbb-data-agent test -e /srv/agent-state/search-budget.json',
      'sudo -u wbb-data-agent test -d /srv/agent-state',
      'sudo -u wbb-data-agent test -x /srv/agent-state',
      'sudo -u wbb-data-agent test -e /srv/agent-state/search-budget.json',
      'sudo -u wbb-data-agent test -d /srv/agent-state',
      'sudo -u wbb-data-agent test -x /srv/agent-state',
    ]);
  });

  test('a budget that could not be checked fails the empty-page check instead of comparing two empty reads', () => {
    // The state directory does not exist for the service user: test -e and test -d both fail, as when sudo is denied.
    const r = rig(`${ENV_TEXT}DATA_AGENT_STATE_DIR=/srv/unreachable\n`);
    const res = smoke(r, ['--issue', '42']);
    expect(lines(res.stdout).filter((l) => l.includes('adjudicate-empty'))).toEqual([
      'FAIL adjudicate-empty: cannot read /srv/unreachable/search-budget.json as wbb-data-agent',
    ]);
  });

  test('an absent token is reported as absent, an empty one as empty', () => {
    const absent = smoke(rig(`DATA_AGENT_PUBLIC_URL=${PUBLIC}\nDATA_AGENT_PORT=3111\n`));
    const empty = smoke(rig(`DATA_AGENT_TOKEN=\nDATA_AGENT_PUBLIC_URL=${PUBLIC}\nDATA_AGENT_PORT=3111\n`));
    expect([lines(absent.stdout)[2], lines(empty.stdout)[2]]).toEqual([
      'FAIL env-file: DATA_AGENT_TOKEN is absent from /etc/wbb-data-agent/data-agent.env',
      'FAIL env-file: DATA_AGENT_TOKEN is empty in /etc/wbb-data-agent/data-agent.env',
    ]);
  });

  test('the env parser is byte-identical in the smoke script and the installer', () => {
    const block = (path: string) => {
      const text = readFileSync(path, 'utf8');
      return text.slice(text.indexOf('# BEGIN env_lookup'), text.indexOf('# END env_lookup'));
    };
    const smokeCopy = block(SCRIPT);
    expect(smokeCopy.startsWith('# BEGIN env_lookup')).toBe(true);
    expect(block(resolve(__dirname, '../deploy/install-data-agent.sh'))).toBe(smokeCopy);
  });

  test('the token goes to the CLI through the environment with the public URL, and never to the output', () => {
    const r = rig();
    const res = smoke(r, ['--with-search', '--issue', '42']);
    expect(res.calls.filter((c) => c.startsWith('npm '))).toEqual([
      `npm data-agent snapshot url=${PUBLIC} token=match`,
      'npm replay:links --snapshot url= token=mismatch',
      `npm data-agent search url=${PUBLIC} token=match`,
      `npm data-agent closeout url=${PUBLIC} token=match`,
      `npm data-agent adjudicate url=${PUBLIC} token=match`,
    ]);
    expect([res.stdout.includes(TOKEN), res.stderr.includes(TOKEN)]).toEqual([false, false]);
  });

  test('asks systemctl only whether the unit is active: no start, stop or restart', () => {
    const r = rig();
    const res = smoke(r, ['--with-search', '--issue', '42', '--with-hydrate', '--adjudicate']);
    expect(res.calls.filter((c) => c.startsWith('systemctl '))).toEqual(['systemctl is-active --quiet wbb-data-agent']);
  });

  test.each([[['--adjudicate']], [['--with-hydrate']], [['--issue', '0']], [['--issue', 'x']], [['--bogus']]])('refuses %j with usage and exit 2', (args) => {
    const res = smoke(rig(), args);
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
  });

  test('a plain run starts by asking sudo, without a password prompt, whether the service user is reachable', () => {
    const res = smoke(rig());
    expect(res.calls.slice(0, 2)).toEqual(['id wbb-data-agent', 'sudo -n -u wbb-data-agent true']);
  });

  test('sudo wanting a password with no terminal is one "cannot run" line on stderr, exit 2, and nothing is run or reported as FAIL', () => {
    const res = smoke(rig(), [], { sudoNeedsPassword: true });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('cannot run: this script needs sudo -u wbb-data-agent, and sudo wants a password — run it in a terminal\n');
    expect(res.calls).toEqual(['id wbb-data-agent', 'sudo -n -u wbb-data-agent true']);
  });

  test('a service user that does not exist is named as such, not blamed on a password; exit 2, nothing run', () => {
    const res = smoke(rig(), [], { userMissing: true });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('cannot run: user wbb-data-agent does not exist — run deploy/install-data-agent.sh first\n');
    expect(res.calls).toEqual(['id wbb-data-agent']);
  });

  test('sudo wanting a password WITH a terminal runs as before: sudo will ask there', () => {
    const r = rig();
    const res = smoke(r, [], { sudoNeedsPassword: true, terminal: true });
    expect(res.code).toBe(0);
    expect(lines(res.stdout)).toEqual([...BASE_OK, ...ALL_SKIPPED, ...TAIL(r), 'all checks passed']);
    expect(res.stderr).toBe('');
  });

  test('a checkout without node_modules/@a2a-js/sdk fails snapshot with "run npm ci"; the dependent checks report as before; the client is never called', () => {
    const r = rig();
    const checkout = makeTempDirectory('wbb-smoke-checkout-');
    mkdirSync(join(checkout, 'scripts'), { recursive: true });
    copyFileSync(SCRIPT, join(checkout, 'scripts/data-agent-smoke.sh'));
    const res = smoke(r, [], { script: join(checkout, 'scripts/data-agent-smoke.sh') });
    expect(res.code).toBe(1);
    expect(lines(res.stdout)).toEqual([
      ...BASE_OK.slice(0, 8),
      'FAIL snapshot: the checkout has no dependencies installed — run npm ci',
      'FAIL snapshot-tables: no snapshot to inspect',
      'FAIL replay-links: no snapshot to replay',
      ...ALL_SKIPPED,
      ...TAIL(r),
      '3 check(s) failed',
    ]);
    expect(res.calls.filter((c) => c.startsWith('npm '))).toEqual([]);
  });

  test('a checkout WITH the SDK installed snapshots as before', () => {
    const r = rig();
    const checkout = makeTempDirectory('wbb-smoke-checkout-');
    mkdirSync(join(checkout, 'scripts'), { recursive: true });
    mkdirSync(join(checkout, 'node_modules/@a2a-js/sdk'), { recursive: true });
    writeFileSync(join(checkout, 'node_modules/@a2a-js/sdk/package.json'), '{}');
    copyFileSync(SCRIPT, join(checkout, 'scripts/data-agent-smoke.sh'));
    const res = smoke(r, [], { script: join(checkout, 'scripts/data-agent-smoke.sh') });
    expect(res.code).toBe(0);
    expect(res.calls.filter((c) => c.startsWith('npm data-agent'))).toEqual([`npm data-agent snapshot url=${PUBLIC} token=match`]);
  });
});

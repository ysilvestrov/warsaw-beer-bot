import { makeTempDirectory } from './test-temp';
import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * scripts/data-agent-smoke.sh cannot run in the gate (it needs the installed service, sudo and the
 * tunnel), so it runs here against stubs on PATH (systemctl, pgrep, sudo, curl, npm, sqlite3) and a
 * fixture host root (WBB_HOST_ROOT): which lines it prints, its exit code, that one failing check
 * does not stop the rest, that the token reaches the CLI only through the environment and never
 * the output, and that it asks systemctl nothing but is-active.
 */
const SCRIPT = resolve(__dirname, 'data-agent-smoke.sh');
const TOKEN = 'f'.repeat(64);
const PUBLIC = 'https://agent.example.test';

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Rig { root: string; bin: string; tmp: string; log: string }

function rig(): Rig {
  const root = makeTempDirectory('wbb-smoke-root-');
  const bin = makeTempDirectory('wbb-smoke-bin-');
  const tmp = makeTempDirectory('wbb-smoke-tmp-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  mkdirSync(join(root, 'etc/wbb-data-agent'), { recursive: true });
  writeFileSync(join(root, 'etc/wbb-data-agent/data-agent.env'),
    `DATA_AGENT_TOKEN=${TOKEN}\nDATA_AGENT_PUBLIC_URL="${PUBLIC}"\nDATA_AGENT_PORT=3111\nDATABASE_PATH=/var/lib/warsaw-beer-bot/bot.db\n`);
  mkdirSync(join(root, 'var/lib/warsaw-beer-bot'), { recursive: true });
  writeFileSync(join(root, 'var/lib/warsaw-beer-bot/bot.db'), 'db');
  chmodSync(join(root, 'var/lib/warsaw-beer-bot/bot.db'), 0o444);
  mkdirSync(join(root, 'var/lib/wbb-data-agent/verdicts'), { recursive: true });

  executable(join(bin, 'systemctl'), 'echo "systemctl $*" >> "$CALL_LOG"\nexit "$UNIT_ACTIVE_EXIT"');
  executable(join(bin, 'pgrep'), 'echo 1');
  executable(join(bin, 'sudo'), 'if [ "$1" = -u ]; then shift 2; fi\nexec "$@"');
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
    '    n=$(( $(cat "$state/.n" 2>/dev/null || echo 0) + SEARCH_STEP )); echo "$n" > "$state/.n"',
    '    printf \'{"day":"%s","used":{"search":%d,"adjudicate":0}}\' "$(date -u +%F)" "$n" > "$state/search-budget.json"',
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

function smoke(r: Rig, args: string[] = [], stub: { localHealthz?: string; searchStep?: number; unitActive?: boolean } = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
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
  'ok   search-budget',
];

const lines = (text: string) => text.split('\n').slice(0, -1);

describe('scripts/data-agent-smoke.sh', () => {
  test('every stub succeeding: the ok lines, the optional checks skipped, exit 0', () => {
    const r = rig();
    const res = smoke(r);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(lines(res.stdout)).toEqual([
      ...BASE_OK,
      'skip hydrate: pass --with-hydrate (spends one search slot)',
      'skip closeout: pass --issue <n>',
      'skip adjudicate-empty: pass --issue <n>',
      'skip adjudicate: pass --adjudicate with --issue <n> (spends budget, leaves a verdict file)',
      ...TAIL(r),
      'all checks passed',
    ]);
  });

  test('with --issue, --with-hydrate and --adjudicate every optional check runs, after the spending note', () => {
    const r = rig();
    const res = smoke(r, ['--issue', '42', '--with-hydrate', '--adjudicate']);
    expect(res.code).toBe(0);
    expect(lines(res.stdout)).toEqual([
      ...BASE_OK,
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
      'skip hydrate: pass --with-hydrate (spends one search slot)',
      'skip closeout: pass --issue <n>',
      'skip adjudicate-empty: pass --issue <n>',
      'skip adjudicate: pass --adjudicate with --issue <n> (spends budget, leaves a verdict file)',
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
    const res = smoke(r, [], { searchStep: 2 });
    expect(res.code).toBe(1);
    expect(lines(res.stdout)[11]).toBe(
      'FAIL search-budget: used.search went 0 -> 2, expected +1 (if this ran across UTC midnight, run it again)');
  });

  test('the token goes to the CLI through the environment with the public URL, and never to the output', () => {
    const r = rig();
    const res = smoke(r, ['--issue', '42']);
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
    const res = smoke(r, ['--issue', '42', '--with-hydrate', '--adjudicate']);
    expect(res.calls.filter((c) => c.startsWith('systemctl '))).toEqual(['systemctl is-active --quiet wbb-data-agent']);
  });

  test.each([[['--adjudicate']], [['--issue', '0']], [['--issue', 'x']], [['--bogus']]])('refuses %j with usage and exit 2', (args) => {
    const res = smoke(rig(), args);
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
  });
});

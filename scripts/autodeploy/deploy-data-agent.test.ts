import { makeTempDirectory } from '../test-temp';
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readDeployedRevision } from '../../src/release/deployed-revision';

/**
 * deploy.sh restarts wbb-data-agent after the bot when its unit is installed, and a failure of
 * that restart never changes the deploy's exit code. Everything privileged is a stub on PATH:
 * `sudo` and `systemctl` append to one ordered log, so the order of the two restarts is visible.
 */
const REPO_ROOT = resolve(__dirname, '../..');
const SHA = 'a'.repeat(40);

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Rig { source: string; state: string; log: string; bin: string; revisionCmd: string }

function rig(): Rig {
  const source = makeTempDirectory('wbb-agent-deploy-src-');
  cpSync(join(REPO_ROOT, 'deploy'), join(source, 'deploy'), { recursive: true });
  executable(join(source, 'deploy/record-deployed.sh'), 'echo "record-deployed $*" >> "$CALL_LOG"');
  const bin = makeTempDirectory('wbb-agent-deploy-bin-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  executable(join(bin, 'sudo'), [
    'echo "sudo $*" >> "$CALL_LOG"',
    'case "$*" in',
    '  "systemctl restart warsaw-beer-bot") exit "$BOT_RESTART_EXIT" ;;',
    '  "-u warsaw-beer-bot bash -lc printf"*) printf "%s" "$5" > "$REVISION_CMD_FILE"; exit "$REVISION_WRITE_EXIT" ;;',
    '  "-n systemctl restart wbb-data-agent") exit "$AGENT_RESTART_EXIT" ;;',
    'esac',
  ].join('\n'));
  executable(join(bin, 'systemctl'), 'echo "systemctl $*" >> "$CALL_LOG"\nexit "$UNIT_CAT_EXIT"');
  // `status` answers GIT_STATUS_FIRST on its first call (the capture before rsync) and GIT_STATUS on every later one.
  executable(join(bin, 'git'), [
    // `rev-parse --verify` is asked four times: admission (TARGET_SHA), next to the pre-rsync status, the stamp, the baseline check.
    // REV_AT_PRESYNC / REV_AT_STAMP / REV_AT_BASELINE (when set) answer the 2nd / 3rd / 4th; the word FAIL makes that call fail.
    'case "$1" in rev-parse)',
    '    n=$(cat "$REV_COUNT_FILE" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$REV_COUNT_FILE"',
    '    answer=""; [ "$n" -ne 2 ] || answer=$REV_AT_PRESYNC; [ "$n" -ne 3 ] || answer=$REV_AT_STAMP; [ "$n" -ne 4 ] || answer=$REV_AT_BASELINE',
    '    [ "$answer" != FAIL ] || exit 1',
    `    echo "\${answer:-${SHA}}" ;;`,
    '  status)',
    '    echo "git $*" >> "$STATUS_COUNT_FILE.log"',
    '    n=$(cat "$STATUS_COUNT_FILE" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$STATUS_COUNT_FILE"',
    '    [ "$GIT_STATUS_EXIT" = 0 ] || [ "$n" -ne "$GIT_STATUS_FAIL_ON" ] || exit 1',
    "    if [ \"$n\" -eq 1 ]; then printf '%s' \"$GIT_STATUS_FIRST\"; else printf '%s' \"$GIT_STATUS\"; fi ;;",
    'esac',
  ].join('\n'));
  executable(join(bin, 'journalctl'), 'exit 0');
  return { source, state: makeTempDirectory('wbb-agent-deploy-state-'), log, bin, revisionCmd: join(bin, 'revision-cmd.txt') };
}

function deploy(r: Rig, stub: {
  unitInstalled: boolean; headAtPreRsync?: string; headAtStamp?: string; headAtBaseline?: string; botRestartExit?: number; agentRestartExit?: number; dirtyTree?: boolean; dirtyBeforeRsync?: boolean; statusFailsOnCall?: number; revisionWriteExit?: number;
}) {
  const res = spawnSync('bash', ['deploy/deploy.sh'], {
    cwd: r.source,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${r.bin}:${process.env.PATH ?? ''}`,
      XDG_STATE_HOME: r.state,
      CALL_LOG: r.log,
      REVISION_CMD_FILE: r.revisionCmd,
      UNIT_CAT_EXIT: stub.unitInstalled ? '0' : '1',
      BOT_RESTART_EXIT: String(stub.botRestartExit ?? 0),
      AGENT_RESTART_EXIT: String(stub.agentRestartExit ?? 0),
      GIT_STATUS: stub.dirtyTree ? ' M src/index.ts' : '',
      GIT_STATUS_FIRST: stub.dirtyBeforeRsync || stub.dirtyTree ? ' M src/index.ts' : '',
      STATUS_COUNT_FILE: join(r.bin, 'status-count'),
      REV_COUNT_FILE: join(r.bin, 'rev-count'),
      REV_AT_PRESYNC: stub.headAtPreRsync ?? '',
      REV_AT_STAMP: stub.headAtStamp ?? '',
      REV_AT_BASELINE: stub.headAtBaseline ?? '',
      GIT_STATUS_EXIT: stub.statusFailsOnCall === undefined ? '0' : '1',
      GIT_STATUS_FAIL_ON: String(stub.statusFailsOnCall ?? 0),
      REVISION_WRITE_EXIT: String(stub.revisionWriteExit ?? 0),
    },
  });
  const calls = readFileSync(r.log, 'utf8').split('\n').filter((l) => l !== '');
  return { code: res.status, stderr: res.stderr, calls };
}

/** The calls from the bot's restart on: what this step adds is visible against its anchor. */
const fromBotRestart = (calls: string[]) => calls.slice(calls.indexOf('sudo systemctl restart warsaw-beer-bot'));

const WARNING = 'WARNING: wbb-data-agent.service did not restart (sudo -n systemctl restart wbb-data-agent failed). '
  + 'The bot\'s deploy is unaffected; the data-agent may be down or still running the previous code. '
  + 'Check: journalctl -u wbb-data-agent -n 50\n';

describe('deploy.sh and wbb-data-agent', () => {
  it('restarts the data-agent once, after the bot and after the deployed baseline is recorded', () => {
    const res = deploy(rig(), { unitInstalled: true });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(fromBotRestart(res.calls)).toEqual([
      'sudo systemctl restart warsaw-beer-bot',
      `record-deployed ${SHA}`,
      'systemctl cat wbb-data-agent.service',
      'sudo -n systemctl restart wbb-data-agent',
    ]);
  });

  it('skips it silently when the unit is not installed', () => {
    const res = deploy(rig(), { unitInstalled: false });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(fromBotRestart(res.calls)).toEqual([
      'sudo systemctl restart warsaw-beer-bot',
      `record-deployed ${SHA}`,
      'systemctl cat wbb-data-agent.service',
    ]);
  });

  it('a failed data-agent restart warns on stderr and leaves the deploy\'s exit code at 0', () => {
    const res = deploy(rig(), { unitInstalled: true, agentRestartExit: 1 });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe(WARNING);
    expect(fromBotRestart(res.calls)).toEqual([
      'sudo systemctl restart warsaw-beer-bot',
      `record-deployed ${SHA}`,
      'systemctl cat wbb-data-agent.service',
      'sudo -n systemctl restart wbb-data-agent',
    ]);
  });

  it('a failed bot restart still fails the deploy with its own code, before the data-agent is looked at', () => {
    const res = deploy(rig(), { unitInstalled: true, botRestartExit: 7 });
    expect(res.code).toBe(7);
    expect(fromBotRestart(res.calls)).toEqual(['sudo systemctl restart warsaw-beer-bot']);
  });
});

const REVISION_WARNING = 'WARNING: could not write /opt/warsaw-beer-bot/dist/REVISION. The deploy continues; the data-agent will report '
  + 'revision null, and `deployed --contains` will answer unknown until the next deploy writes it.\n';

/** What deploy.sh runs as the bot user to leave `value` in dist/REVISION: whole file or nothing. */
const revisionWrite = (value: string) => 'sudo -u warsaw-beer-bot bash -lc '
  + `printf '%s\\n' '${value}' > /opt/warsaw-beer-bot/dist/REVISION.tmp && mv /opt/warsaw-beer-bot/dist/REVISION.tmp /opt/warsaw-beer-bot/dist/REVISION`;

const BUILD = 'sudo -u warsaw-beer-bot bash -lc cd /opt/warsaw-beer-bot && npm ci && npm run build && npm prune --omit=dev';

/** The steps whose order matters, in the order they ran. */
const keySteps = (calls: string[]) => calls.filter((c) => c === BUILD || c.startsWith('sudo -u warsaw-beer-bot bash -lc printf')
  || c === 'sudo systemctl restart warsaw-beer-bot' || c.startsWith('record-deployed') || c === 'sudo -n systemctl restart wbb-data-agent');

describe('deploy.sh writes dist/REVISION', () => {
  // The inner command deploy.sh hands to `bash -lc`, run for real (bash -c, no sudo) against a
  // temp directory standing in for /opt/warsaw-beer-bot, and read back by the service's own reader.
  it.each([
    ['a clean tree', false, SHA],
    ['a dirty tree', true, null],
  ])('the command written for %s leaves a file the service reads as %j', (_label, dirtyTree, expected) => {
    const r = rig();
    deploy(r, { unitInstalled: true, dirtyTree });
    const app = makeTempDirectory('wbb-agent-deploy-app-');
    mkdirSync(join(app, 'dist'));
    const inner = readFileSync(r.revisionCmd, 'utf8').replaceAll('/opt/warsaw-beer-bot', app);
    const ran = spawnSync('bash', ['-c', inner], { encoding: 'utf8' });
    expect({ status: ran.status, stderr: ran.stderr, revision: readDeployedRevision(join(app, 'dist')), files: readdirSync(join(app, 'dist')) })
      .toEqual({ status: 0, stderr: '', revision: expected, files: ['REVISION'] });
  });

  it('writes the HEAD sha after the build, before the bot restarts, and the data-agent restarts last', () => {
    const res = deploy(rig(), { unitInstalled: true });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(keySteps(res.calls)).toEqual([
      BUILD,
      revisionWrite(SHA),
      'sudo systemctl restart warsaw-beer-bot',
      `record-deployed ${SHA}`,
      'sudo -n systemctl restart wbb-data-agent',
    ]);
  });

  it('a dirty working tree writes the word dirty, never the sha', () => {
    const res = deploy(rig(), { unitInstalled: true, dirtyTree: true });
    expect(keySteps(res.calls)).toEqual([
      BUILD,
      revisionWrite('dirty'),
      'sudo systemctl restart warsaw-beer-bot',
      'record-deployed ',
      'sudo -n systemctl restart wbb-data-agent',
    ]);
  });

  it('a tree that was dirty when rsync copied it is stamped dirty even if it is clean again at the stamp, and the baseline is cleared', () => {
    const res = deploy(rig(), { unitInstalled: true, dirtyBeforeRsync: true });
    expect(keySteps(res.calls)).toEqual([
      BUILD,
      revisionWrite('dirty'),
      'sudo systemctl restart warsaw-beer-bot',
      'record-deployed ',
      'sudo -n systemctl restart wbb-data-agent',
    ]);
  });

  it.each([[1], [2]])('a git status that fails on call %i is stamped dirty', (call) => {
    const res = deploy(rig(), { unitInstalled: true, statusFailsOnCall: call });
    expect(res.calls.filter((c) => c === revisionWrite('dirty'))).toEqual([revisionWrite('dirty')]);
  });

  it('a HEAD that moved between admission and the stamp is stamped dirty, though the tree is clean both times', () => {
    const res = deploy(rig(), { unitInstalled: true, headAtStamp: 'b'.repeat(40) });
    expect(res.calls.filter((c) => c.startsWith('sudo -u warsaw-beer-bot bash -lc printf'))).toEqual([revisionWrite('dirty')]);
  });

  it('a HEAD that was another commit when rsync copied the tree is stamped dirty and the baseline cleared, though it is back at the stamp', () => {
    const res = deploy(rig(), { unitInstalled: true, headAtPreRsync: 'b'.repeat(40) });
    expect({
      stamps: res.calls.filter((c) => c.startsWith('sudo -u warsaw-beer-bot bash -lc printf')),
      baseline: res.calls.filter((c) => c.startsWith('record-deployed')),
    }).toEqual({ stamps: [revisionWrite('dirty')], baseline: ['record-deployed '] });
  });

  it('a HEAD that cannot be read next to the pre-rsync status is stamped dirty', () => {
    const res = deploy(rig(), { unitInstalled: true, headAtPreRsync: 'FAIL' });
    expect(res.calls.filter((c) => c.startsWith('sudo -u warsaw-beer-bot bash -lc printf'))).toEqual([revisionWrite('dirty')]);
  });

  it('a HEAD that cannot be read at the stamp is stamped dirty', () => {
    const res = deploy(rig(), { unitInstalled: true, headAtStamp: 'FAIL' });
    expect(res.calls.filter((c) => c.startsWith('sudo -u warsaw-beer-bot bash -lc printf'))).toEqual([revisionWrite('dirty')]);
  });

  it('a git status that fails at the baseline check clears the baseline instead of reading as clean', () => {
    const res = deploy(rig(), { unitInstalled: true, statusFailsOnCall: 3 });
    expect(res.calls.filter((c) => c.startsWith('record-deployed'))).toEqual(['record-deployed ']);
  });

  it('a HEAD that is another commit at the baseline check clears the baseline', () => {
    const res = deploy(rig(), { unitInstalled: true, headAtBaseline: 'b'.repeat(40) });
    expect(res.calls.filter((c) => c.startsWith('record-deployed'))).toEqual(['record-deployed ']);
  });

  it('a HEAD that cannot be read at the baseline check clears the baseline', () => {
    const res = deploy(rig(), { unitInstalled: true, headAtBaseline: 'FAIL' });
    expect(res.calls.filter((c) => c.startsWith('record-deployed'))).toEqual(['record-deployed ']);
  });

  it('the two stamp captures ask for untracked files explicitly; the baseline check after the restart keeps its own form', () => {
    const r = rig();
    deploy(r, { unitInstalled: true });
    expect(readFileSync(join(r.bin, 'status-count.log'), 'utf8').split('\n').filter((l) => l !== '')).toEqual([
      'git status --porcelain --untracked-files=normal',
      'git status --porcelain --untracked-files=normal',
      'git status --porcelain',
    ]);
  });

  it('a failed write warns on stderr, keeps exit code 0 and still restarts the bot and the data-agent', () => {
    const res = deploy(rig(), { unitInstalled: true, revisionWriteExit: 1 });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe(REVISION_WARNING);
    expect(keySteps(res.calls)).toEqual([
      BUILD,
      revisionWrite(SHA),
      'sudo systemctl restart warsaw-beer-bot',
      `record-deployed ${SHA}`,
      'sudo -n systemctl restart wbb-data-agent',
    ]);
  });
});

/** `Key=value` lines of one [Section] of a unit file, comments and blank lines dropped. */
function unitSection(text: string, section: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const header = /^\[(.+)\]$/.exec(line);
    if (header) current = header[1];
    else if (current === section && line !== '' && !line.startsWith('#')) out.push(line);
  }
  return out;
}

describe('the wbb-data-agent unit and its sudoers rule', () => {
  const unit = readFileSync(join(REPO_ROOT, 'deploy/wbb-data-agent.service'), 'utf8');

  it('orders itself after the bot without depending on it (no Requires/PartOf/BindsTo either way)', () => {
    expect(unitSection(unit, 'Unit')).toEqual([
      'Description=Warsaw Beer Bot data-agent (triage data service)',
      'Wants=network-online.target',
      'After=network-online.target warsaw-beer-bot.service',
      // After a code rollback past the commit that ships it, the unit is skipped, not failed every 5 s.
      'ConditionPathExists=/opt/warsaw-beer-bot/dist/data-agent/index.js',
      // Any other crash loop ends in `failed` instead of looping forever.
      'StartLimitIntervalSec=300',
      'StartLimitBurst=5',
    ]);
    expect(readFileSync(join(REPO_ROOT, 'deploy/warsaw-beer-bot.service'), 'utf8')).not.toContain('wbb-data-agent');
  });

  it('reads its env file from its own directory, outside the one deploy.sh re-owns to the bot', () => {
    expect(unitSection(unit, 'Service').filter((l) => /^(EnvironmentFile|Restart|RestartSec)=/.test(l))).toEqual([
      'EnvironmentFile=/etc/wbb-data-agent/data-agent.env',
      'Restart=on-failure',
      'RestartSec=5',
    ]);
  });

  it('no file under deploy/ or scripts/ still names the old env file path', () => {
    // Built from parts so this file does not name it either.
    const old = ['', 'etc', 'warsaw-beer-bot', 'data-agent.env'].join('/');
    const files = ['deploy', 'scripts'].flatMap((dir) => readdirSync(join(REPO_ROOT, dir), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name)));
    expect(files.filter((f) => readFileSync(f, 'utf8').includes(old))).toEqual([]);
  });

  it('runs as its own user; outside its state directory it may write only under the database directory'
    + ' (the directory, not the files: a file bind mount would pin the inode a restore replaces)', () => {
    const service = unitSection(unit, 'Service');
    expect(service.filter((l) => /^(User|Group|StateDirectory|StateDirectoryMode|NoNewPrivileges|ProtectSystem|ProtectHome|PrivateTmp|ReadOnlyPaths|ReadWritePaths)=/.test(l)))
      .toEqual([
        'User=wbb-data-agent',
        'Group=wbb-data-agent',
        'StateDirectory=wbb-data-agent',
        'StateDirectoryMode=0700',
        'NoNewPrivileges=yes',
        'ProtectSystem=strict',
        'ProtectHome=yes',
        'PrivateTmp=yes',
        'ReadWritePaths=/var/lib/warsaw-beer-bot',
      ]);
  });

  it('names the database directory in exactly one ReadWritePaths= line and has no ReadOnlyPaths= anywhere', () => {
    const lines = unit.split('\n');
    expect({
      readWrite: lines.filter((l) => l.startsWith('ReadWritePaths=')),
      readOnly: lines.filter((l) => l.startsWith('ReadOnlyPaths=')),
    }).toEqual({ readWrite: ['ReadWritePaths=/var/lib/warsaw-beer-bot'], readOnly: [] });
  });

  it('the sudoers file grants exactly the restart deploy.sh runs, nothing else', () => {
    const rules = readFileSync(join(REPO_ROOT, 'deploy/sudoers.d/wbb-data-agent'), 'utf8')
      .split('\n').filter((l) => l !== '' && !l.startsWith('#'));
    expect(rules).toEqual(['ysi ALL=(root) NOPASSWD: /usr/bin/systemctl restart wbb-data-agent']);
  });
});

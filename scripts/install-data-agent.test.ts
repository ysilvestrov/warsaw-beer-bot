import { makeTempDirectory } from './test-temp';
import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * deploy/install-data-agent.sh under WBB_HOST_ROOT, with `id`, `useradd`, `stat`, `visudo` and
 * `systemctl` stubbed on PATH (each logs its argv): the order of its steps, that it refuses before
 * the code is deployed and before the env file exists (writing no secret itself), that a sudoers
 * file visudo rejects is never made live, and that a second run changes nothing.
 */
const ROOT = resolve(__dirname, '..');
const SCRIPT = join(ROOT, 'deploy/install-data-agent.sh');

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Rig { root: string; bin: string; log: string }

function rig(host: { deployed?: boolean; envFile?: boolean } = {}): Rig {
  const root = makeTempDirectory('wbb-install-agent-root-');
  const bin = makeTempDirectory('wbb-install-agent-bin-');
  const log = join(bin, 'calls.log');
  writeFileSync(log, '');
  if (host.deployed ?? true) {
    mkdirSync(join(root, 'opt/warsaw-beer-bot/dist/data-agent'), { recursive: true });
    writeFileSync(join(root, 'opt/warsaw-beer-bot/dist/data-agent/index.js'), '');
  }
  if (host.envFile ?? true) {
    mkdirSync(join(root, 'etc/wbb-data-agent'), { recursive: true });
    writeFileSync(join(root, 'etc/wbb-data-agent/data-agent.env'), 'DATA_AGENT_TOKEN=secret\nDATA_AGENT_PORT=3111\n');
  }
  executable(join(bin, 'id'), [
    'if [ "$#" -eq 2 ] && [ "$2" = wbb-data-agent ]; then echo "id $*" >> "$CALL_LOG"; exit "$USER_EXISTS_EXIT"; fi',
    'exec /usr/bin/id "$@"',
  ].join('\n'));
  executable(join(bin, 'useradd'), 'echo "useradd $*" >> "$CALL_LOG"');
  executable(join(bin, 'stat'), [
    '[ -e "${!#}" ] || exit 1',
    'case "${!#}" in */data-agent.env) echo "$STAT_OUT" ;; *) echo "$DIR_STAT_OUT" ;; esac',
  ].join('\n'));
  executable(join(bin, 'visudo'), 'echo "visudo $*" >> "$CALL_LOG"\nexit "$VISUDO_EXIT"');
  executable(join(bin, 'systemctl'), [
    'echo "systemctl $*" >> "$CALL_LOG"',
    'if [ "$1" = is-active ]; then exit "$ACTIVE_EXIT"; fi',
  ].join('\n'));
  return { root, bin, log };
}

function install(r: Rig, stub: { userExists?: boolean; stat?: string; dirStat?: string; visudoExit?: number; active?: boolean } = {}) {
  writeFileSync(r.log, '');
  const res = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${r.bin}:${process.env.PATH ?? ''}`,
      WBB_HOST_ROOT: r.root,
      CALL_LOG: r.log,
      USER_EXISTS_EXIT: stub.userExists ?? true ? '0' : '1',
      STAT_OUT: stub.stat ?? 'wbb-data-agent 600',
      DIR_STAT_OUT: stub.dirStat ?? 'root 755',
      VISUDO_EXIT: String(stub.visudoExit ?? 0),
      ACTIVE_EXIT: stub.active ? '0' : '3',
    },
  });
  const calls = readFileSync(r.log, 'utf8').split('\n').filter((l) => l !== '').map((l) => l.replaceAll(r.root, '<R>'));
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, calls };
}

const NEXT_STEPS = [
  '',
  '== next steps ==',
  '1. Cloudflare dashboard -> the existing tunnel -> Public Hostname: the host of DATA_AGENT_PUBLIC_URL',
  '   -> service http://127.0.0.1:3111',
  '2. As the operator, from this checkout:  bash scripts/data-agent-smoke.sh [--issue <n>]',
  '',
].join('\n');

describe('deploy/install-data-agent.sh', () => {
  test('refuses before the first deploy that ships the data-agent, touching nothing', () => {
    const res = install(rig({ deployed: false }));
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('ERROR: /opt/warsaw-beer-bot/dist/data-agent/index.js does not exist yet — run deploy/deploy.sh '
      + 'from a checkout that ships the data-agent first, then re-run this. Nothing was changed.\n');
    expect(res.calls).toEqual([]);
  });

  test('creates the user, then refuses without the env file, printing how to create it and creating nothing', () => {
    const r = rig({ envFile: false });
    const res = install(r, { userExists: false });
    expect(res.code).toBe(1);
    expect(res.calls).toEqual([
      'id -u wbb-data-agent',
      'useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin wbb-data-agent',
    ]);
    expect(res.stderr).toBe([
      'ERROR: /etc/wbb-data-agent/data-agent.env does not exist. Create it from the example (this script never writes secrets):',
      '',
      '  sudo install -m 600 -o wbb-data-agent -g wbb-data-agent deploy/data-agent.env.example /etc/wbb-data-agent/data-agent.env',
      '  sudoedit /etc/wbb-data-agent/data-agent.env      # DATA_AGENT_TOKEN (openssl rand -hex 32), DATA_AGENT_PUBLIC_URL, search keys',
      '',
      'then re-run: sudo bash deploy/install-data-agent.sh',
      '',
    ].join('\n'));
    expect({
      dir: statSync(join(r.root, 'etc/wbb-data-agent')).isDirectory(),
      dirMode: statSync(join(r.root, 'etc/wbb-data-agent')).mode & 0o777,
      file: existsSync(join(r.root, 'etc/wbb-data-agent/data-agent.env')),
    }).toEqual({ dir: true, dirMode: 0o755, file: false });
    expect(res.stdout.split('\n')[2]).toBe('env dir: created /etc/wbb-data-agent (root, 0755)');
  });

  test.each(['wbb-data-agent 755', 'root 775'])('refuses an env directory that is %j, before looking at the file', (dirStat) => {
    const r = rig();
    const res = install(r, { dirStat });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe(`ERROR: /etc/wbb-data-agent is '${dirStat}' (owner mode); it must be 'root 755':\n`
      + '  sudo chown root:root /etc/wbb-data-agent && sudo chmod 755 /etc/wbb-data-agent\n');
    expect(res.calls).toEqual(['id -u wbb-data-agent']);
  });

  test.each(['root 600', 'wbb-data-agent 640'])('refuses an env file that is %j, before sudoers or the unit', (stat) => {
    const r = rig();
    const res = install(r, { stat });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe(`ERROR: /etc/wbb-data-agent/data-agent.env is '${stat}' (owner mode); it must be 'wbb-data-agent 600':\n`
      + '  sudo chown wbb-data-agent:wbb-data-agent /etc/wbb-data-agent/data-agent.env && sudo chmod 600 /etc/wbb-data-agent/data-agent.env\n');
    expect(res.calls).toEqual(['id -u wbb-data-agent']);
    expect(existsSync(join(r.root, 'etc/sudoers.d'))).toBe(false);
  });

  test('installs the checked sudoers rule, then the unit, then enables and starts it', () => {
    const r = rig();
    const res = install(r);
    expect(res.code).toBe(0);
    expect(res.calls).toEqual([
      'id -u wbb-data-agent',
      'visudo -cf <R>/etc/sudoers.d/.wbb-data-agent.new',
      'systemctl daemon-reload',
      'systemctl is-active --quiet wbb-data-agent',
      'systemctl enable --now wbb-data-agent',
    ]);
    expect(res.stdout).toBe([
      'entry point: /opt/warsaw-beer-bot/dist/data-agent/index.js exists',
      'user wbb-data-agent: already exists',
      'env dir: /etc/wbb-data-agent already exists (root, 0755)',
      'env file: /etc/wbb-data-agent/data-agent.env is owned by wbb-data-agent, mode 600',
      'sudoers: installed /etc/sudoers.d/wbb-data-agent',
      'unit: installed /etc/systemd/system/wbb-data-agent.service',
      'systemd: daemon-reload done',
      'systemd: wbb-data-agent enabled and started',
      NEXT_STEPS,
    ].join('\n'));
    expect({
      sudoers: readFileSync(join(r.root, 'etc/sudoers.d/wbb-data-agent'), 'utf8'),
      sudoersMode: statSync(join(r.root, 'etc/sudoers.d/wbb-data-agent')).mode & 0o777,
      sudoersDir: readdirSync(join(r.root, 'etc/sudoers.d')),
      unit: readFileSync(join(r.root, 'etc/systemd/system/wbb-data-agent.service'), 'utf8'),
      unitMode: statSync(join(r.root, 'etc/systemd/system/wbb-data-agent.service')).mode & 0o777,
    }).toEqual({
      sudoers: readFileSync(join(ROOT, 'deploy/sudoers.d/wbb-data-agent'), 'utf8'),
      sudoersMode: 0o440,
      sudoersDir: ['wbb-data-agent'],
      unit: readFileSync(join(ROOT, 'deploy/wbb-data-agent.service'), 'utf8'),
      unitMode: 0o644,
    });
  });

  test('a second run finds everything in place and only enables the running unit', () => {
    const r = rig();
    install(r);
    const res = install(r, { active: true });
    expect(res.code).toBe(0);
    expect(res.calls).toEqual([
      'id -u wbb-data-agent',
      'systemctl daemon-reload',
      'systemctl is-active --quiet wbb-data-agent',
      'systemctl enable wbb-data-agent',
    ]);
    expect(res.stdout.split('\n').slice(4, 8)).toEqual([
      'sudoers: /etc/sudoers.d/wbb-data-agent already up to date',
      'unit: /etc/systemd/system/wbb-data-agent.service already up to date',
      'systemd: daemon-reload done',
      'systemd: wbb-data-agent was already running; enabled (a changed unit applies on its next restart)',
    ]);
  });

  test('a sudoers file visudo rejects never becomes live, and nothing after it runs', () => {
    const r = rig();
    const res = install(r, { visudoExit: 1 });
    expect(res.code).toBe(1);
    expect(res.calls).toEqual(['id -u wbb-data-agent', 'visudo -cf <R>/etc/sudoers.d/.wbb-data-agent.new']);
    expect({
      sudoersDir: readdirSync(join(r.root, 'etc/sudoers.d')),
      unit: existsSync(join(r.root, 'etc/systemd/system/wbb-data-agent.service')),
    }).toEqual({ sudoersDir: ['.wbb-data-agent.new'], unit: false });
  });
});

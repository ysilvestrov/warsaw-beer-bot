import { makeTempDirectory } from './test-temp';
import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * deploy/install-data-agent.sh under WBB_HOST_ROOT, with `id`, `useradd`, `stat`, `visudo` and
 * `systemctl` stubbed on PATH (each logs its argv): the order of its steps, that it refuses before
 * the code is deployed and before the env file exists (writing no secret itself), that a sudoers
 * file visudo rejects is never made live, and that a second run changes nothing. The grant step runs
 * the REAL setfacl/getfacl on the fixture's /var/lib/warsaw-beer-bot, with `nobody` (a user every
 * Linux box has) standing in for wbb-data-agent through WBB_GRANT_USER; a setfacl wrapper on PATH
 * logs its argv before running the real one.
 */
const ROOT = resolve(__dirname, '..');
const SCRIPT = join(ROOT, 'deploy/install-data-agent.sh');
const GOOD_ENV = `DATA_AGENT_TOKEN=${'t'.repeat(32)}\nDATA_AGENT_PUBLIC_URL=https://agent.example.test\nDATA_AGENT_PORT=3111\n`;

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Rig { root: string; bin: string; log: string }

const DB_DIR = 'var/lib/warsaw-beer-bot';

function rig(host: { deployed?: boolean; envFile?: boolean; envText?: string; botDb?: boolean } = {}): Rig {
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
    writeFileSync(join(root, 'etc/wbb-data-agent/data-agent.env'), host.envText ?? GOOD_ENV);
  }
  // The bot's database directory as deploy.sh leaves it (755) with the bot's bot.db (644).
  mkdirSync(join(root, DB_DIR), { recursive: true });
  chmodSync(join(root, DB_DIR), 0o755);
  if (host.botDb ?? true) dbFile(root, 'bot.db');
  executable(join(bin, 'id'), [
    'if [ "$#" -eq 2 ] && [ "$2" = wbb-data-agent ]; then echo "id $*" >> "$CALL_LOG"; exit "$USER_EXISTS_EXIT"; fi',
    'exec /usr/bin/id "$@"',
  ].join('\n'));
  executable(join(bin, 'useradd'), 'echo "useradd $*" >> "$CALL_LOG"');
  executable(join(bin, 'stat'), [
    '[ -e "${!#}" ] || exit 1',
    'case "${!#}" in',
    '  */data-agent.env) echo "$STAT_OUT" ;;',
    '  */sudoers.d/wbb-data-agent) echo "$SUDOERS_STAT_OUT" ;;',
    '  */wbb-data-agent.service) echo "$UNIT_STAT_OUT" ;;',
    '  *) echo "$DIR_STAT_OUT" ;;',
    'esac',
  ].join('\n'));
  executable(join(bin, 'getent'), 'exit "$GROUP_EXISTS_EXIT"');
  // SETFACL_NOOP=1: a setfacl that claims success and changes nothing (the read-back must catch it).
  executable(join(bin, 'setfacl'), [
    'echo "setfacl $*" >> "$CALL_LOG"',
    '[ "$SETFACL_NOOP" = 1 ] && exit 0',
    'exec /usr/bin/setfacl "$@"',
  ].join('\n'));
  executable(join(bin, 'visudo'), 'echo "visudo $*" >> "$CALL_LOG"\nexit "$VISUDO_EXIT"');
  executable(join(bin, 'systemctl'), [
    'echo "systemctl $*" >> "$CALL_LOG"',
    // The n-th is-active call exits with the n-th code of ACTIVE_SEQ.
    'if [ "$1" = is-active ]; then',
    '  n=$(cat "$CALL_LOG.n" 2>/dev/null || echo 0); echo $((n + 1)) > "$CALL_LOG.n"',
    '  read -r -a seq <<< "$ACTIVE_SEQ"; exit "${seq[$n]}"',
    'fi',
  ].join('\n'));
  return { root, bin, log };
}

/** A regular file in the fixture's database directory, mode 644 (what the bot's umask 022 gives). */
function dbFile(root: string, name: string): string {
  const path = join(root, DB_DIR, name);
  writeFileSync(path, name);
  chmodSync(path, 0o644);
  return path;
}

/** getfacl -cp of a fixture path, as the test reads it (the script's own reading is what is tested). */
function acl(path: string): string {
  return spawnSync('getfacl', ['-cp', path], { encoding: 'utf8' }).stdout;
}

const DIR_PLAIN = 'user::rwx\ngroup::r-x\nother::r-x\n\n';
const DIR_GRANTED = 'user::rwx\ngroup::r-x\nother::r-x\n'
  + 'default:user::rwx\ndefault:user:nobody:rw-\ndefault:group::r-x\ndefault:mask::rwx\ndefault:other::r-x\n\n';
const FILE_PLAIN = 'user::rw-\ngroup::r--\nother::r--\n\n';
const FILE_GRANTED = 'user::rw-\nuser:nobody:rw-\ngroup::r--\nmask::rw-\nother::r--\n\n';

/** The tools the script needs before its grant step, without setfacl and getfacl. */
function pathWithoutAcl(): string {
  const dir = makeTempDirectory('wbb-install-agent-noacl-');
  for (const tool of ['bash', 'dirname', 'cat', 'install', 'cmp', 'mkdir', 'mv']) symlinkSync(`/usr/bin/${tool}`, join(dir, tool));
  return dir;
}

function install(r: Rig, stub: { userExists?: boolean; stat?: string; dirStat?: string; sudoersStat?: string; unitStat?: string; groupExists?: boolean; visudoExit?: number; activeSeq?: string; asRoot?: boolean; setfaclNoop?: boolean; noAclTools?: boolean } = {}) {
  writeFileSync(r.log, '');
  writeFileSync(`${r.log}.n`, '0');
  const res = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: stub.noAclTools ? `${r.bin}:${pathWithoutAcl()}` : `${r.bin}:${process.env.PATH ?? ''}`,
      WBB_GRANT_USER: 'nobody',
      SETFACL_NOOP: stub.setfaclNoop ? '1' : '0',
      // Without the host root the script is in production mode and must refuse a non-root caller.
      WBB_HOST_ROOT: stub.asRoot === false ? '' : r.root,
      CALL_LOG: r.log,
      USER_EXISTS_EXIT: stub.userExists ?? true ? '0' : '1',
      STAT_OUT: stub.stat ?? 'wbb-data-agent 600',
      DIR_STAT_OUT: stub.dirStat ?? 'root 755',
      SUDOERS_STAT_OUT: stub.sudoersStat ?? 'root 440',
      UNIT_STAT_OUT: stub.unitStat ?? 'root 644',
      GROUP_EXISTS_EXIT: stub.groupExists ?? true ? '0' : '2',
      VISUDO_EXIT: String(stub.visudoExit ?? 0),
      ACTIVE_SEQ: stub.activeSeq ?? '3 0',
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
  '2. As the operator, from this checkout:  bash scripts/data-agent-smoke.sh --issue <n>',
  '   (<n>: any orphan-triage issue; spends nothing; its apply-writable line is the grant seen from inside the unit)',
  '3. Then once:  bash scripts/data-agent-smoke.sh --with-search   (spends one search slot)',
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
      'setfacl -d -m u:nobody:rw- <R>/var/lib/warsaw-beer-bot',
      'setfacl -m u:nobody:rw- <R>/var/lib/warsaw-beer-bot/bot.db',
      'systemctl daemon-reload',
      'systemctl is-active --quiet wbb-data-agent',
      'systemctl enable --now wbb-data-agent',
      'systemctl is-active --quiet wbb-data-agent',
    ]);
    expect(res.stdout).toBe([
      'entry point: /opt/warsaw-beer-bot/dist/data-agent/index.js exists',
      'user wbb-data-agent: already exists',
      'env dir: /etc/wbb-data-agent already exists (root, 0755)',
      'env file: /etc/wbb-data-agent/data-agent.env is owned by wbb-data-agent, mode 600; DATA_AGENT_TOKEN and DATA_AGENT_PUBLIC_URL are set',
      'sudoers: installed /etc/sudoers.d/wbb-data-agent',
      'unit: installed /etc/systemd/system/wbb-data-agent.service',
      'grant: /var/lib/warsaw-beer-bot — default ACL set (files created in it inherit user:nobody:rw-)',
      'grant: /var/lib/warsaw-beer-bot/bot.db — set user:nobody:rw-',
      'grant: /var/lib/warsaw-beer-bot/bot.db-wal — does not exist; it will inherit from the directory\'s default ACL',
      'grant: /var/lib/warsaw-beer-bot/bot.db-shm — does not exist; it will inherit from the directory\'s default ACL',
      'grant: verified with getfacl — nobody may write 1 existing database file(s), not the directory',
      'systemd: daemon-reload done',
      'systemd: wbb-data-agent enabled and started',
      'systemd: wbb-data-agent is active',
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

  test('a second run finds everything in place: no setfacl, the same ACLs, and the running unit only enabled, not restarted', () => {
    const r = rig();
    dbFile(r.root, 'bot.db-wal');
    dbFile(r.root, 'bot.db-shm');
    expect(install(r).code).toBe(0);
    const paths = ['', '/bot.db', '/bot.db-wal', '/bot.db-shm'].map((p) => join(r.root, DB_DIR) + p);
    const before = paths.map(acl);
    const res = install(r, { activeSeq: '0 0' });
    expect(res.code).toBe(0);
    expect(res.calls).toEqual([
      'id -u wbb-data-agent',
      'systemctl daemon-reload',
      'systemctl is-active --quiet wbb-data-agent',
      'systemctl enable wbb-data-agent',
      'systemctl is-active --quiet wbb-data-agent',
    ]);
    expect(res.stdout.split('\n').slice(4, 11)).toEqual([
      'sudoers: /etc/sudoers.d/wbb-data-agent already up to date',
      'unit: /etc/systemd/system/wbb-data-agent.service already up to date',
      'grant: already in place',
      'grant: verified with getfacl — nobody may write 3 existing database file(s), not the directory',
      'systemd: daemon-reload done',
      'systemd: wbb-data-agent was already running; enabled; nothing changed in this run, so not restarted',
      'systemd: wbb-data-agent is active',
    ]);
    expect(paths.map(acl)).toEqual(before);
    expect(before).toEqual([DIR_GRANTED, FILE_GRANTED, FILE_GRANTED, FILE_GRANTED]);
  });

  test('a sudoers drop-in with the right content but the wrong owner or mode is installed again', () => {
    const r = rig();
    install(r);
    const res = install(r, { sudoersStat: 'root 644', activeSeq: '0 0' });
    expect(res.code).toBe(0);
    expect(res.calls.slice(0, 2)).toEqual(['id -u wbb-data-agent', 'visudo -cf <R>/etc/sudoers.d/.wbb-data-agent.new']);
    expect(res.stdout.split('\n')[4]).toBe('sudoers: installed /etc/sudoers.d/wbb-data-agent');
  });

  test('a unit with the right content but the wrong owner or mode is installed again', () => {
    const r = rig();
    install(r);
    const res = install(r, { unitStat: 'wbb-data-agent 666', activeSeq: '0 0' });
    expect(res.code).toBe(0);
    expect(res.stdout.split('\n')[5]).toBe('unit: installed /etc/systemd/system/wbb-data-agent.service');
    // The grant was already in place: the changed unit file alone restarts the running unit.
    expect(res.calls.filter((c) => c.startsWith('setfacl') || c.startsWith('systemctl restart'))).toEqual(['systemctl restart wbb-data-agent']);
    expect(res.stdout.split('\n')[11]).toBe('systemd: wbb-data-agent was running; enabled and restarted (the unit file or the grant changed in this run)');
  });

  test('an existing user without a group of its name fails before anything is installed', () => {
    const r = rig();
    const res = install(r, { groupExists: false });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('ERROR: user wbb-data-agent exists but no group named wbb-data-agent does — create it '
      + '(groupadd --system wbb-data-agent) and make it the user\'s group (usermod -g wbb-data-agent wbb-data-agent). Nothing was changed.\n');
    expect({ calls: res.calls, sudoers: existsSync(join(r.root, 'etc/sudoers.d')) }).toEqual({ calls: ['id -u wbb-data-agent'], sudoers: false });
  });

  test.each([
    ['sudoers', 'etc/sudoers.d/wbb-data-agent', '/etc/sudoers.d/wbb-data-agent', 'Nothing was installed.'],
    ['unit', 'etc/systemd/system/wbb-data-agent.service', '/etc/systemd/system/wbb-data-agent.service', 'The unit was not installed.'],
  ])('refuses when the %s destination is a directory, instead of moving the file into it', (_name, rel, shown, tail) => {
    const r = rig();
    mkdirSync(join(r.root, rel), { recursive: true });
    const res = install(r);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe(`ERROR: ${shown} is a directory — remove it, then re-run. ${tail}\n`);
    expect(readdirSync(join(r.root, rel))).toEqual([]);
  });

  test('an export assignment in the env file fails naming the line number, showing nothing of the line', () => {
    const secret = 's'.repeat(40);
    const res = install(rig({ envText: `DATA_AGENT_PUBLIC_URL=https://a.example\n  export private material=${secret}\n` }));
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('ERROR: /etc/wbb-data-agent/data-agent.env line 2 starts with \'export \'; '
      + 'systemd\'s EnvironmentFile does not accept \'export\' — write KEY=... without it (nothing of the line is shown)\n');
    expect({ calls: res.calls, leaked: res.stdout.includes(secret) || res.stderr.includes(secret) || res.stderr.includes('private') }).toEqual({ calls: ['id -u wbb-data-agent'], leaked: false });
  });

  test.each([
    ['sudoers', 'etc/sudoers.d/wbb-data-agent', '/etc/sudoers.d/wbb-data-agent', 'Nothing was installed.'],
    ['unit', 'etc/systemd/system/wbb-data-agent.service', '/etc/systemd/system/wbb-data-agent.service', 'The unit was not installed.'],
  ])('refuses when the %s destination is a symlink to a directory', (_name, rel, shown, tail) => {
    const r = rig();
    mkdirSync(join(r.root, 'elsewhere'));
    mkdirSync(join(r.root, rel, '..'), { recursive: true });
    symlinkSync(join(r.root, 'elsewhere'), join(r.root, rel));
    const res = install(r);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe(`ERROR: ${shown} is a directory — remove it, then re-run. ${tail}\n`);
    expect(readdirSync(join(r.root, 'elsewhere'))).toEqual([]);
  });

  test('a unit that is not active right after start fails the install with the status hint', () => {
    const res = install(rig(), { activeSeq: '3 3' });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('FAIL wbb-data-agent is not active after start — see: systemctl status wbb-data-agent '
      + 'and journalctl -u wbb-data-agent -n 50\n');
    expect(res.calls.slice(-2)).toEqual(['systemctl enable --now wbb-data-agent', 'systemctl is-active --quiet wbb-data-agent']);
  });

  test('refuses to run as a non-root user outside the test root', () => {
    const res = install(rig(), { asRoot: false });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('ERROR: run as root: sudo bash deploy/install-data-agent.sh\n');
    expect(res.calls).toEqual([]);
  });

  test('refuses an env directory that is a symlink', () => {
    const r = rig({ envFile: false });
    mkdirSync(join(r.root, 'elsewhere'));
    mkdirSync(join(r.root, 'etc'), { recursive: true });
    symlinkSync(join(r.root, 'elsewhere'), join(r.root, 'etc/wbb-data-agent'));
    const res = install(r);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('ERROR: /etc/wbb-data-agent exists and is not a directory (a symlink or something else) — '
      + 'replace it with a directory. Nothing else was changed.\n');
    expect(res.calls).toEqual(['id -u wbb-data-agent']);
  });

  test('refuses an env file that is a symlink', () => {
    const r = rig({ envFile: false });
    mkdirSync(join(r.root, 'etc/wbb-data-agent'), { recursive: true });
    writeFileSync(join(r.root, 'real.env'), GOOD_ENV);
    symlinkSync(join(r.root, 'real.env'), join(r.root, 'etc/wbb-data-agent/data-agent.env'));
    const res = install(r);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('ERROR: /etc/wbb-data-agent/data-agent.env is not a regular file (a symlink or something else) — '
      + 'replace it with a regular file. Nothing else was changed.\n');
    expect(res.calls).toEqual(['id -u wbb-data-agent']);
  });

  test.each([
    ['an absent token', `DATA_AGENT_PUBLIC_URL=https://a.example\n`,
      'ERROR: DATA_AGENT_TOKEN is absent from /etc/wbb-data-agent/data-agent.env — add it (openssl rand -hex 32) with sudoedit /etc/wbb-data-agent/data-agent.env\n'],
    ['a token of 31 characters', `DATA_AGENT_TOKEN=${'s'.repeat(31)}\nDATA_AGENT_PUBLIC_URL=https://a.example\n`,
      'ERROR: DATA_AGENT_TOKEN in /etc/wbb-data-agent/data-agent.env is shorter than 32 characters — generate one with openssl rand -hex 32 (the value is not shown)\n'],
    ['an empty URL (as the example ships it)', `DATA_AGENT_TOKEN=${'s'.repeat(32)}\nDATA_AGENT_PUBLIC_URL=\n`,
      'ERROR: DATA_AGENT_PUBLIC_URL is absent or empty in /etc/wbb-data-agent/data-agent.env — set the tunnel\'s https:// origin with sudoedit /etc/wbb-data-agent/data-agent.env\n'],
    ['an absent URL', `DATA_AGENT_TOKEN=${'s'.repeat(32)}\n`,
      'ERROR: DATA_AGENT_PUBLIC_URL is absent or empty in /etc/wbb-data-agent/data-agent.env — set the tunnel\'s https:// origin with sudoedit /etc/wbb-data-agent/data-agent.env\n'],
    ['an http URL', `DATA_AGENT_TOKEN=${'s'.repeat(32)}\nDATA_AGENT_PUBLIC_URL=http://a.example\n`,
      'ERROR: DATA_AGENT_PUBLIC_URL in /etc/wbb-data-agent/data-agent.env does not start with https:// (the value is not shown)\n'],
  ])('refuses %s, naming the key, never the value, and never enables the unit', (_case, envText, message) => {
    const res = install(rig({ envText }));
    expect(res.code).toBe(1);
    expect(res.stderr).toBe(message);
    expect(res.calls).toEqual(['id -u wbb-data-agent']);
    expect(res.stdout.includes('s'.repeat(31))).toBe(false);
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

  describe('the grant (stage 3a): write on exactly the three database files, through ACLs', () => {
    test('a first run sets the directory\'s default entry and an access entry on bot.db, -wal and -shm, and restarts the running unit', () => {
      const r = rig();
      dbFile(r.root, 'bot.db-wal');
      dbFile(r.root, 'bot.db-shm');
      const res = install(r, { activeSeq: '0 0' });
      expect(res.code).toBe(0);
      expect(res.calls.filter((c) => c.startsWith('setfacl') || c.startsWith('systemctl restart'))).toEqual([
        'setfacl -d -m u:nobody:rw- <R>/var/lib/warsaw-beer-bot',
        'setfacl -m u:nobody:rw- <R>/var/lib/warsaw-beer-bot/bot.db',
        'setfacl -m u:nobody:rw- <R>/var/lib/warsaw-beer-bot/bot.db-wal',
        'setfacl -m u:nobody:rw- <R>/var/lib/warsaw-beer-bot/bot.db-shm',
        'systemctl restart wbb-data-agent',
      ]);
      expect(['', '/bot.db', '/bot.db-wal', '/bot.db-shm'].map((p) => acl(join(r.root, DB_DIR) + p)))
        .toEqual([DIR_GRANTED, FILE_GRANTED, FILE_GRANTED, FILE_GRANTED]);
      expect(res.stdout.split('\n').slice(6, 11)).toEqual([
        'grant: /var/lib/warsaw-beer-bot — default ACL set (files created in it inherit user:nobody:rw-)',
        'grant: /var/lib/warsaw-beer-bot/bot.db — set user:nobody:rw-',
        'grant: /var/lib/warsaw-beer-bot/bot.db-wal — set user:nobody:rw-',
        'grant: /var/lib/warsaw-beer-bot/bot.db-shm — set user:nobody:rw-',
        'grant: verified with getfacl — nobody may write 3 existing database file(s), not the directory',
      ]);
    });

    test('a backup next to bot.db (bot.db.pre-v22) keeps its ACL: the files are named, never globbed', () => {
      const r = rig();
      const backup = dbFile(r.root, 'bot.db.pre-v22');
      expect(acl(backup)).toBe(FILE_PLAIN);
      expect(install(r).code).toBe(0);
      expect(acl(backup)).toBe(FILE_PLAIN);
      expect(acl(join(r.root, DB_DIR, 'bot.db'))).toBe(FILE_GRANTED);
    });

    test('a file whose mask someone narrowed (chmod 644 after the grant) is repaired by the next run, which restarts the unit', () => {
      const r = rig();
      expect(install(r).code).toBe(0);
      chmodSync(join(r.root, DB_DIR, 'bot.db'), 0o644);
      expect(acl(join(r.root, DB_DIR, 'bot.db'))).toBe('user::rw-\nuser:nobody:rw-\t#effective:r--\ngroup::r--\nmask::r--\nother::r--\n\n');
      const res = install(r, { activeSeq: '0 0' });
      expect(res.code).toBe(0);
      expect(res.calls.filter((c) => c.startsWith('setfacl') || c.startsWith('systemctl restart'))).toEqual([
        'setfacl -m u:nobody:rw- <R>/var/lib/warsaw-beer-bot/bot.db',
        'systemctl restart wbb-data-agent',
      ]);
      expect(res.stdout.split('\n').slice(6, 8)).toEqual([
        'grant: /var/lib/warsaw-beer-bot — default ACL already in place',
        'grant: /var/lib/warsaw-beer-bot/bot.db — set user:nobody:rw-',
      ]);
      expect(acl(join(r.root, DB_DIR, 'bot.db'))).toBe(FILE_GRANTED);
    });

    test.each([
      ['bot.db is missing', (root: string) => root, '/var/lib/warsaw-beer-bot/bot.db is missing or not a regular file (a symlink or something else) — the bot creates it on its first start. The grant was not made.', false],
      ['bot.db is a symlink', (root: string) => symlinkSync(dbFile(root, 'real.db'), join(root, DB_DIR, 'bot.db')), '/var/lib/warsaw-beer-bot/bot.db is missing or not a regular file (a symlink or something else) — the bot creates it on its first start. The grant was not made.', false],
      ['bot.db-wal is a symlink', (root: string) => symlinkSync(dbFile(root, 'real.db'), join(root, DB_DIR, 'bot.db-wal')), '/var/lib/warsaw-beer-bot/bot.db-wal is not a regular file (a symlink or something else) — the grant was not made.', true],
    ])('refuses when %s, before any setfacl and before systemd', (_case, arrange, message, botDb) => {
      const r = rig({ botDb });
      arrange(r.root);
      const files = readdirSync(join(r.root, DB_DIR)).sort();
      const res = install(r);
      expect([res.code, res.stderr]).toEqual([1, `ERROR: ${message}\n`]);
      expect(res.calls).toEqual(['id -u wbb-data-agent', 'visudo -cf <R>/etc/sudoers.d/.wbb-data-agent.new']);
      expect(acl(join(r.root, DB_DIR))).toBe(DIR_PLAIN);
      expect(readdirSync(join(r.root, DB_DIR)).sort()).toEqual(files);
    });

    test('refuses a database directory that is a symlink, granting nothing on its target', () => {
      const r = rig({ botDb: false });
      rmdirSync(join(r.root, DB_DIR));
      mkdirSync(join(r.root, 'elsewhere'));
      chmodSync(join(r.root, 'elsewhere'), 0o755);
      writeFileSync(join(r.root, 'elsewhere/bot.db'), 'db');
      symlinkSync(join(r.root, 'elsewhere'), join(r.root, DB_DIR));
      const res = install(r);
      expect([res.code, res.stderr]).toEqual([1, 'ERROR: /var/lib/warsaw-beer-bot is not a directory (missing, a symlink or something else) — '
        + 'the bot\'s deploy creates it. The grant was not made.\n']);
      expect(res.calls).toEqual(['id -u wbb-data-agent', 'visudo -cf <R>/etc/sudoers.d/.wbb-data-agent.new']);
      expect(acl(join(r.root, 'elsewhere'))).toBe(DIR_PLAIN);
    });

    test('without setfacl/getfacl on PATH: ERROR naming the package, before any change of this step and before systemd', () => {
      const r = rig();
      const res = install(r, { noAclTools: true });
      expect([res.code, res.stderr]).toEqual([1, 'ERROR: setfacl/getfacl not found — install them: sudo apt-get install acl, then re-run. The grant was not made.\n']);
      expect(res.calls).toEqual(['id -u wbb-data-agent', 'visudo -cf <R>/etc/sudoers.d/.wbb-data-agent.new']);
      expect([acl(join(r.root, DB_DIR)), acl(join(r.root, DB_DIR, 'bot.db'))]).toEqual([DIR_PLAIN, FILE_PLAIN]);
    });

    test('a setfacl that reports success but changes nothing fails the read-back, naming each path, before systemd', () => {
      const r = rig();
      const res = install(r, { setfaclNoop: true });
      expect(res.code).toBe(1);
      expect(res.stderr).toBe([
        'FAIL grant: /var/lib/warsaw-beer-bot has no default:user:nobody:rw- (getfacl -cp /var/lib/warsaw-beer-bot)',
        'FAIL grant: /var/lib/warsaw-beer-bot/bot.db lacks user:nobody:rw- with mask::rw- (getfacl -cp /var/lib/warsaw-beer-bot/bot.db)',
        '',
      ].join('\n'));
      expect(res.calls.filter((c) => c.startsWith('systemctl'))).toEqual([]);
    });

    test('a write entry for the service on the directory itself fails the read-back: it could create or delete files there', () => {
      const r = rig();
      expect(spawnSync('setfacl', ['-m', 'u:nobody:rwx', join(r.root, DB_DIR)]).status).toBe(0);
      const res = install(r);
      expect(res.code).toBe(1);
      expect(res.stderr).toBe('FAIL grant: /var/lib/warsaw-beer-bot gives nobody write on the directory itself — it could create or delete files there; '
        + 'remove it: sudo setfacl -x u:nobody /var/lib/warsaw-beer-bot\n');
      expect(res.calls.filter((c) => c.startsWith('systemctl'))).toEqual([]);
    });
  });
});

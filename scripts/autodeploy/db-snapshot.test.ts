import { makeTempDirectory } from '../test-temp';
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync, readdirSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Merge-deploy (spec 2026-09-30, P1–P3). The rollback window is only as good
 * as these five operations, so every one runs against REAL SQLite files.
 */
const SCRIPT = resolve(__dirname, '../../deploy/db-snapshot.sh');

function snap(...args: string[]): { code: number | null; out: string; err: string } {
  return snapWith(process.env, ...args);
}

function snapWith(env: NodeJS.ProcessEnv, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A PATH with what `restore` runs, and no getfacl/setfacl. */
function pathWithoutAclTools(): string {
  const dir = makeTempDirectory('wbb-snap-noacl-');
  for (const tool of ['bash', 'tr', 'sha256sum', 'cut', 'cp', 'chmod', 'mv', 'rm']) symlinkSync(`/usr/bin/${tool}`, join(dir, tool));
  return dir;
}

const aclOf = (p: string) => spawnSync('getfacl', ['-cp', p], { encoding: 'utf8' }).stdout;

function sha(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function tags(p: string): string[] {
  const db = new Database(p, { readonly: true });
  try {
    return (db.prepare('SELECT tag FROM t ORDER BY id').all() as { tag: string }[]).map((r) => r.tag);
  } finally {
    db.close();
  }
}

/** A DB file whose rows are committed but still ONLY in the WAL. */
function walOnlyDb(dir: string, rows: string[]): { path: string; db: Database.Database } {
  const path = join(dir, 'bot.db');
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, tag TEXT)');
  const ins = db.prepare('INSERT INTO t(tag) VALUES (?)');
  for (const r of rows) ins.run(r);
  return { path, db };
}

/** A closed, checkpointed DB with the given rows. */
function plainDb(path: string, rows: string[]): void {
  const db = new Database(path);
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, tag TEXT)');
  const ins = db.prepare('INSERT INTO t(tag) VALUES (?)');
  for (const r of rows) ins.run(r);
  db.close();
}

describe('db-snapshot.sh snapshot', () => {
  it('captures rows that are committed only to the WAL, and writes a matching checksum', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const { path, db } = walOnlyDb(dir, ['a', 'b']);
    // Premise: the main file alone does NOT hold the table yet — otherwise
    // this test would pass for a snapshot that ignores the WAL.
    copyFileSync(path, join(dir, 'main-only.db'));
    // Read-write on purpose: a read-only open of a WAL file without its -shm fails.
    const mainOnly = new Database(join(dir, 'main-only.db'));
    const inMain = mainOnly.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 't'").get() as { n: number };
    mainOnly.close();
    expect(inMain.n).toBe(0);

    const out = join(dir, 'snaps', '20260930T120000Z-abc1234-pre.db');
    const r = snap('snapshot', path, out);
    db.close();

    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(out);
    expect(tags(out)).toEqual(['a', 'b']);
    expect(readFileSync(`${out}.sha256`, 'utf8').trim()).toBe(sha(out));
    expect(existsSync(`${out}.partial`)).toBe(false);
  });

  it('refuses to overwrite an existing snapshot', () => {
    const dir = makeTempDirectory('wbb-snap-');
    plainDb(join(dir, 'bot.db'), ['a']);
    const out = join(dir, 'x-pre.db');
    writeFileSync(out, 'keep me');

    const r = snap('snapshot', join(dir, 'bot.db'), out);

    expect(r.code).toBe(1);
    expect(readFileSync(out, 'utf8')).toBe('keep me');
  });

  it('refuses a target path containing a quote instead of splicing it into SQL', () => {
    const dir = makeTempDirectory('wbb-snap-');
    plainDb(join(dir, 'bot.db'), ['a']);
    const out = join(dir, "it's-pre.db");

    const r = snap('snapshot', join(dir, 'bot.db'), out);

    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
  });
});

describe('db-snapshot.sh post', () => {
  it('copies the database with its -wal and -shm byte for byte', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const { path, db } = walOnlyDb(dir, ['a']);
    const post = join(dir, 'x-rollback-post');

    const r = snap('post', path, post);
    const walSha = sha(`${path}-wal`); // before close(): closing checkpoints and deletes the WAL
    db.close();

    expect(r.code).toBe(0);
    expect(readdirSync(post).sort()).toEqual(['bot.db', 'bot.db-shm', 'bot.db-wal']);
    expect(sha(join(post, 'bot.db-wal'))).toBe(walSha);
  });
});

describe('db-snapshot.sh mark-rollback', () => {
  it('renames the snapshot and its checksum and prints the new path', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const pre = join(dir, '20260930T120000Z-abc1234-pre.db');
    writeFileSync(pre, 'db');
    writeFileSync(`${pre}.sha256`, 'h\n');

    const r = snap('mark-rollback', pre);

    const marked = join(dir, '20260930T120000Z-abc1234-rollback-pre.db');
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(marked);
    expect(readdirSync(dir).sort()).toEqual([
      '20260930T120000Z-abc1234-rollback-pre.db',
      '20260930T120000Z-abc1234-rollback-pre.db.sha256',
    ]);
  });

  it('refuses a file that is not a pre snapshot, and leaves it alone', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const other = join(dir, 'bot.db');
    writeFileSync(other, 'db');

    const r = snap('mark-rollback', other);

    expect(r.code).toBe(1);
    expect(readdirSync(dir)).toEqual(['bot.db']);
  });
});

describe('db-snapshot.sh restore', () => {
  it('replaces the database with the snapshot and removes the stale -wal/-shm', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(live, ['new']);
    writeFileSync(`${live}-wal`, 'stale wal');
    writeFileSync(`${live}-shm`, 'stale shm');
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', '20260930T120000Z-abc1234-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);

    const r = snap('restore', pre, live);

    expect(r.code).toBe(0);
    expect(tags(live)).toEqual(['old']);
    expect(existsSync(`${live}-wal`)).toBe(false);
    expect(existsSync(`${live}-shm`)).toBe(false);
    expect(existsSync(`${live}.restore-partial`)).toBe(false);
  });

  // Stage 3a harness: the data-agent writes bot.db through an ACL whose mask is the group bits.
  it('gives the restored database the mode of the file it replaces (664 stays 664)', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(live, ['new']);
    chmodSync(live, 0o664);
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', 'x-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);
    // A snapshot mode no umask can turn into 664, so a restore that kept the copy's own mode fails here.
    chmodSync(pre, 0o600);

    const r = snap('restore', pre, live);

    expect([r.code, tags(live), statSync(live).mode & 0o777]).toEqual([0, ['old'], 0o664]);
  });

  it('restores when there is no database to replace yet, with the snapshot\'s own mode', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', 'x-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);
    chmodSync(pre, 0o600);
    expect(existsSync(live)).toBe(false);

    const r = snap('restore', pre, live);

    expect([r.code, r.err, tags(live), statSync(live).mode & 0o777]).toEqual([0, '', ['old'], 0o600]);
  });

  it('keeps the data-agent\'s ACL write on the restored database: the inherited entry is not masked', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(live, ['new']);
    // What install-data-agent.sh does, with `nobody` standing in for wbb-data-agent.
    expect(spawnSync('setfacl', ['-m', 'u:nobody:rw-', live]).status).toBe(0);
    expect(spawnSync('setfacl', ['-d', '-m', 'u:nobody:rw-', dir]).status).toBe(0);
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', 'x-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);
    chmodSync(pre, 0o600);

    expect(aclOf(live)).toBe('user::rw-\nuser:nobody:rw-\ngroup::r--\nmask::rw-\nother::r--\n\n');

    const r = snap('restore', pre, live);

    expect(r.code).toBe(0);
    // The live file's ACL, copied entry for entry: mask::rw- is what lets the service write.
    expect(aclOf(live)).toBe('user::rw-\nuser:nobody:rw-\ngroup::r--\nmask::rw-\nother::r--\n\n');
  });

  // AI review round 1, finding 5: the copy inherits the directory's default ACL, every entry masked;
  // copying only the mode would widen the mask for an entry the live file never had.
  it('gives an entry of the directory\'s default ACL that the live file lacks nothing: the live ACL is copied, not its mode', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(live, ['new']);
    expect(spawnSync('setfacl', ['-m', 'u:nobody:rw-', live]).status).toBe(0);
    expect(spawnSync('setfacl', ['-d', '-m', 'u:nobody:rw-,g:daemon:rw-', dir]).status).toBe(0);
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', 'x-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);
    chmodSync(pre, 0o600);
    const liveAcl = aclOf(live);
    expect(liveAcl).toBe('user::rw-\nuser:nobody:rw-\ngroup::r--\nmask::rw-\nother::r--\n\n');

    const r = snap('restore', pre, live);

    expect([r.code, tags(live), aclOf(live)]).toEqual([0, ['old'], liveAcl]);
  });

  // AI review round 2, finding 13: the copy is made before its ACL; a failed ACL copy removes it.
  it('a setfacl that fails: the database is not replaced and no restore-partial copy is left, 1', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(live, ['new']);
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', 'x-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);
    const bin = makeTempDirectory('wbb-snap-bin-');
    writeFileSync(join(bin, 'setfacl'), '#!/bin/bash\necho "setfacl: refused" >&2\nexit 1\n', { mode: 0o755 });
    const files = readdirSync(dir).sort();

    const r = snapWith({ ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, 'restore', pre, live);

    expect([r.code, r.out, r.err, tags(live), readdirSync(dir).sort()]).toEqual([
      1, '', `setfacl: refused\ndb-snapshot: could not copy the ACL of ${live} onto the restored copy; ${live} was not replaced\n`, ['new'], files,
    ]);
  });

  it('without getfacl/setfacl on PATH falls back to the replaced file\'s mode (664 stays 664)', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(live, ['new']);
    chmodSync(live, 0o664);
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', 'x-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);
    chmodSync(pre, 0o600);

    const r = snapWith({ ...process.env, PATH: pathWithoutAclTools() }, 'restore', pre, live);

    expect([r.code, r.err, tags(live), statSync(live).mode & 0o777]).toEqual([0, '', ['old'], 0o664]);
  });

  it('refuses a snapshot whose checksum does not match, leaving the database untouched', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const live = join(dir, 'bot.db');
    plainDb(live, ['new']);
    plainDb(join(dir, 'old.db'), ['old']);
    const pre = join(dir, 's', 'x-rollback-pre.db');
    expect(snap('snapshot', join(dir, 'old.db'), pre).code).toBe(0);
    writeFileSync(`${pre}.sha256`, '0'.repeat(64) + '\n');

    const r = snap('restore', pre, live);

    expect(r.code).toBe(1);
    expect(tags(live)).toEqual(['new']);
  });
});

describe('db-snapshot.sh prune', () => {
  it('keeps the newest N settled snapshots and never touches a rollback pair', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const names = [
      '20260901T000000Z-aaaaaaa-rollback-pre.db',
      '20260902T000000Z-bbbbbbb-pre.db',
      '20260903T000000Z-ccccccc-pre.db',
      '20260904T000000Z-ddddddd-pre.db',
      '20260905T000000Z-eeeeeee-pre.db',
      '20260906T000000Z-fffffff-pre.db',
    ];
    for (const n of names) {
      writeFileSync(join(dir, n), n);
      writeFileSync(join(dir, `${n}.sha256`), 'h\n');
    }

    const r = snap('prune', dir, '3');

    expect(r.code).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([
      '20260901T000000Z-aaaaaaa-rollback-pre.db',
      '20260901T000000Z-aaaaaaa-rollback-pre.db.sha256',
      '20260904T000000Z-ddddddd-pre.db',
      '20260904T000000Z-ddddddd-pre.db.sha256',
      '20260905T000000Z-eeeeeee-pre.db',
      '20260905T000000Z-eeeeeee-pre.db.sha256',
      '20260906T000000Z-fffffff-pre.db',
      '20260906T000000Z-fffffff-pre.db.sha256',
    ]);
  });

  it('refuses keep=0 and deletes nothing', () => {
    const dir = makeTempDirectory('wbb-snap-');
    writeFileSync(join(dir, '20260902T000000Z-bbbbbbb-pre.db'), 'x');

    const r = snap('prune', dir, '0');

    expect(r.code).toBe(1);
    expect(readdirSync(dir)).toEqual(['20260902T000000Z-bbbbbbb-pre.db']);
  });
});

describe('db-snapshot.sh usage', () => {
  it('exits 64 on an unknown subcommand', () => {
    expect(snap('frobnicate').code).toBe(64);
  });
});

describe('db-snapshot.sh mark-unverified (R2/R3)', () => {
  it('renames an unwatched deploy\'s snapshot so prune keeps it', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const pre = join(dir, '20260930T120000Z-abc1234-pre.db');
    writeFileSync(pre, 'db');
    writeFileSync(`${pre}.sha256`, 'h\n');
    writeFileSync(join(dir, '20260930T130000Z-bbbbbbb-pre.db'), 'newer');
    writeFileSync(join(dir, '20260930T130000Z-bbbbbbb-pre.db.sha256'), 'h\n');

    const r = snap('mark-unverified', pre);
    const pruned = snap('prune', dir, '1');

    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(join(dir, '20260930T120000Z-abc1234-unverified-pre.db'));
    expect(pruned.code).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([
      '20260930T120000Z-abc1234-unverified-pre.db',
      '20260930T120000Z-abc1234-unverified-pre.db.sha256',
      '20260930T130000Z-bbbbbbb-pre.db',
      '20260930T130000Z-bbbbbbb-pre.db.sha256',
    ]);
  });

  it('refuses to re-mark a rollback snapshot', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const marked = join(dir, '20260930T120000Z-abc1234-rollback-pre.db');
    writeFileSync(marked, 'db');
    writeFileSync(`${marked}.sha256`, 'h\n');

    const r = snap('mark-unverified', marked);

    expect(r.code).toBe(1);
    expect(readdirSync(dir).sort()).toEqual([
      '20260930T120000Z-abc1234-rollback-pre.db',
      '20260930T120000Z-abc1234-rollback-pre.db.sha256',
    ]);
  });
});

describe('db-snapshot.sh discard (R9)', () => {
  it('removes an unmarked pre snapshot and its checksum', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const pre = join(dir, '20260930T120000Z-abc1234-pre.db');
    writeFileSync(pre, 'db');
    writeFileSync(`${pre}.sha256`, 'h\n');

    const r = snap('discard', pre);

    expect(r.code).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('never discards a marked snapshot', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const marked = join(dir, '20260930T120000Z-abc1234-rollback-pre.db');
    writeFileSync(marked, 'db');

    const r = snap('discard', marked);

    expect(r.code).toBe(1);
    expect(readdirSync(dir)).toEqual(['20260930T120000Z-abc1234-rollback-pre.db']);
  });
});

describe('db-snapshot.sh unmark (plan b2 Task 3: a resolved incident returns its evidence to retention)', () => {
  /** A pre snapshot and its checksum under `name` in a fresh directory. */
  function pair(name: string): string {
    const dir = makeTempDirectory('wbb-snap-');
    writeFileSync(join(dir, name), 'db');
    writeFileSync(join(dir, `${name}.sha256`), 'h\n');
    return dir;
  }

  it.each([
    ['a rollback snapshot', '20260930T120000Z-abc1234-rollback-pre.db'],
    ['an unverified snapshot', '20260930T120000Z-abc1234-unverified-pre.db'],
  ])('renames %s and its checksum back to -pre.db and prints the new path', (_kind, name) => {
    const dir = pair(name);
    const r = snap('unmark', join(dir, name));
    expect([r.code, r.out, r.err]).toEqual([0, `${join(dir, '20260930T120000Z-abc1234-pre.db')}\n`, '']);
    expect(readdirSync(dir).sort()).toEqual(['20260930T120000Z-abc1234-pre.db', '20260930T120000Z-abc1234-pre.db.sha256']);
    expect(readFileSync(join(dir, '20260930T120000Z-abc1234-pre.db'), 'utf8')).toBe('db');
  });

  // #904 AI review: the pair moves together or not at all.
  it('a checksum that cannot be renamed puts the snapshot back: nothing renamed, 1', () => {
    const name = '20260930T120000Z-abc1234-rollback-pre.db';
    const dir = pair(name);
    const bin = makeTempDirectory('wbb-snap-bin-');
    // mv on PATH that refuses the checksum and does every other rename itself.
    writeFileSync(join(bin, 'mv'), '#!/bin/bash\ncase "$1" in *.sha256) exit 1 ;; esac\nexec /bin/mv "$@"\n', { mode: 0o755 });
    const r = spawnSync('bash', [SCRIPT, 'unmark', join(dir, name)], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` } });
    expect([r.status, r.stdout, r.stderr, readdirSync(dir).sort()]).toEqual([
      1, '', `db-snapshot: could not rename ${join(dir, name)}.sha256; nothing was renamed\n`, [name, `${name}.sha256`],
    ]);
  });

  it('a snapshot that cannot be renamed puts its checksum back: nothing renamed, 1', () => {
    const name = '20260930T120000Z-abc1234-rollback-pre.db';
    const dir = pair(name);
    const bin = makeTempDirectory('wbb-snap-bin-');
    // mv on PATH that refuses the snapshot and does every other rename itself.
    writeFileSync(join(bin, 'mv'), '#!/bin/bash\ncase "$1" in *.sha256) exec /bin/mv "$@" ;; esac\nexit 1\n', { mode: 0o755 });
    const r = spawnSync('bash', [SCRIPT, 'unmark', join(dir, name)], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` } });
    expect([r.status, r.stdout, r.stderr, readdirSync(dir).sort()]).toEqual([
      1, '', `db-snapshot: could not rename ${join(dir, name)}; nothing was renamed\n`, [name, `${name}.sha256`],
    ]);
  });

  it('finishes a run killed between the renames (the checksum moved, the snapshot not): 0, the pair whole', () => {
    const dir = makeTempDirectory('wbb-snap-');
    writeFileSync(join(dir, '20260930T120000Z-abc1234-rollback-pre.db'), 'db');
    // sha256 of the 2 bytes "db" (printf db | sha256sum).
    writeFileSync(join(dir, '20260930T120000Z-abc1234-pre.db.sha256'), '7bdc25d1694ef984782a16f6f1710c1c6bc83ba7a131b515baf532bea021d011\n');
    const r = snap('unmark', join(dir, '20260930T120000Z-abc1234-rollback-pre.db'));
    expect([r.code, r.out, r.err, readdirSync(dir).sort()]).toEqual([
      0, `${join(dir, '20260930T120000Z-abc1234-pre.db')}\n`, '', ['20260930T120000Z-abc1234-pre.db', '20260930T120000Z-abc1234-pre.db.sha256'],
    ]);
  });

  it('a checksum at the unmarked name that is not the snapshot\'s: refused (1), nothing renamed', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const marked = join(dir, '20260930T120000Z-abc1234-rollback-pre.db');
    writeFileSync(marked, 'db');
    writeFileSync(join(dir, '20260930T120000Z-abc1234-pre.db.sha256'), `${'0'.repeat(64)}\n`);
    const r = snap('unmark', marked);
    expect([r.code, r.out, r.err, readdirSync(dir).sort()]).toEqual([
      1, '', `db-snapshot: ${join(dir, '20260930T120000Z-abc1234-pre.db.sha256')} is not the checksum of ${marked}; nothing was renamed\n`,
      ['20260930T120000Z-abc1234-pre.db.sha256', '20260930T120000Z-abc1234-rollback-pre.db'],
    ]);
  });

  it('refuses an unmarked snapshot, and renames nothing', () => {
    const dir = pair('20260930T120000Z-abc1234-pre.db');
    const p = join(dir, '20260930T120000Z-abc1234-pre.db');
    const r = snap('unmark', p);
    expect([r.code, r.out, r.err]).toEqual([1, '', `db-snapshot: not a marked pre snapshot: ${p}\n`]);
    expect(readdirSync(dir).sort()).toEqual(['20260930T120000Z-abc1234-pre.db', '20260930T120000Z-abc1234-pre.db.sha256']);
  });

  it('refuses a snapshot that is not there', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const p = join(dir, '20260930T120000Z-abc1234-rollback-pre.db');
    const r = snap('unmark', p);
    expect([r.code, r.err, readdirSync(dir)]).toEqual([1, `db-snapshot: no snapshot at ${p}\n`, []]);
  });

  it('refuses a snapshot without its checksum, and renames nothing', () => {
    const dir = makeTempDirectory('wbb-snap-');
    const p = join(dir, '20260930T120000Z-abc1234-rollback-pre.db');
    writeFileSync(p, 'db');
    const r = snap('unmark', p);
    expect([r.code, r.err, readdirSync(dir)]).toEqual([1, `db-snapshot: no checksum for ${p}\n`, ['20260930T120000Z-abc1234-rollback-pre.db']]);
  });

  it.each([
    ['the snapshot', '20260930T120000Z-abc1234-pre.db'],
    ['the checksum', '20260930T120000Z-abc1234-pre.db.sha256'],
  ])('refuses when %s it would become already exists, and renames nothing', (_what, existing) => {
    const dir = pair('20260930T120000Z-abc1234-rollback-pre.db');
    writeFileSync(join(dir, existing), 'other');
    const r = snap('unmark', join(dir, '20260930T120000Z-abc1234-rollback-pre.db'));
    expect([r.code, r.err]).toEqual([1, `db-snapshot: refusing to overwrite ${join(dir, '20260930T120000Z-abc1234-pre.db')}\n`]);
    expect(readdirSync(dir).sort()).toEqual([existing, '20260930T120000Z-abc1234-rollback-pre.db', '20260930T120000Z-abc1234-rollback-pre.db.sha256'].sort());
    expect(readFileSync(join(dir, existing), 'utf8')).toBe('other');
  });

  it('an unmarked snapshot counts for prune again: the oldest of four is pruned with keep=3', () => {
    const dir = pair('20260901T000000Z-aaaaaaa-rollback-pre.db');
    for (const n of ['20260902T000000Z-bbbbbbb-pre.db', '20260903T000000Z-ccccccc-pre.db', '20260904T000000Z-ddddddd-pre.db']) {
      writeFileSync(join(dir, n), n);
      writeFileSync(join(dir, `${n}.sha256`), 'h\n');
    }
    expect(snap('unmark', join(dir, '20260901T000000Z-aaaaaaa-rollback-pre.db')).code).toBe(0);
    const r = snap('prune', dir, '3');
    expect([r.code, r.out]).toEqual([0, `pruned ${join(dir, '20260901T000000Z-aaaaaaa-pre.db')}\n`]);
    expect(readdirSync(dir).sort()).toEqual([
      '20260902T000000Z-bbbbbbb-pre.db', '20260902T000000Z-bbbbbbb-pre.db.sha256',
      '20260903T000000Z-ccccccc-pre.db', '20260903T000000Z-ccccccc-pre.db.sha256',
      '20260904T000000Z-ddddddd-pre.db', '20260904T000000Z-ddddddd-pre.db.sha256',
    ]);
  });

  it('takes exactly one path (usage 64 otherwise)', () => {
    expect([snap('unmark').code, snap('unmark', 'a', 'b').code]).toEqual([64, 64]);
  });
});

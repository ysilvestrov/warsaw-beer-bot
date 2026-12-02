import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isHoldPath, checkHold } from './deploy-hold-check';

const AUTODEPLOY = resolve(__dirname, '../../deploy/autodeploy.sh');
const IMAGE_AUTODEPLOY = resolve(__dirname, '../../deploy/image/autodeploy.sh');
const CLI = resolve(__dirname, 'deploy-hold-check.ts');

// Held alike by the flat controller and the image controller.
const TABLE_COMMON: Array<[string, boolean]> = [
  ['deploy/sudoers.d/warsaw-beer-bot', true],
  ['deploy/litestream.yml', true],
  ['deploy/litestream.service', true],
  ['deploy/wbb-autodeploy.service', true],
  ['deploy/wbb-autodeploy.timer', true],
  ['deploy/wbb-reboot-request.path', true],
  ['deploy/install-autodeploy.sh', true],
  ['deploy/install-resource-monitor.sh', true],
  ['deploy/rsync-filter', true],
  ['deploy/autodeploy.sh', true],
  ['deploy/ships.sh', true],
  ['deploy/read-env.sh', true],
  ['deploy/installed-current.sh', true],
  ['deploy/db-snapshot.sh', true],
  ['deploy/trial-migrate.cjs', true],
  ['scripts/ops/host_patch_collect.py', true],
  ['scripts/ops/reboot_request.py', true],
  // wbb-data-agent (triage fixer): unit, sudoers rule and installer are human steps by the existing
  // patterns; the env example is a template the human copies, and changing it changes nothing on the host.
  ['deploy/wbb-data-agent.service', true],
  ['deploy/sudoers.d/wbb-data-agent', true],
  ['deploy/install-data-agent.sh', true],
  ['deploy/data-agent.env.example', false],
  ['scripts/data-agent-smoke.sh', false],
  ['deploy/warsaw-beer-bot.service', false],
  ['deploy/deploy.sh', false],
  ['deploy/record-deployed.sh', false],
  ['deploy/README.md', false],
  ['src/index.ts', false],
  ['docs/x.md', false],
];

// The image deployer's own installed copies (plan 2026-10-12-wbb-image-transition-b-core, "Рішення" п.12):
// held by the image controller and here; the flat controller does not know them (п.1).
const TABLE_IMAGE: Array<[string, boolean]> = [
  ['deploy/image/autodeploy.sh', true],
  ['deploy/image/helper/wbb_image.py', true],
  ['deploy/image/helper/bounded.py', true],
  ['deploy/image/helper/wbb-image.sh', true],
  ['deploy/image/helper/test_wbb_image.py', true],
  ['deploy/image/warsaw-beer-bot.container', true],
  ['deploy/image/deploy.sh', false],
  ['deploy/image/Dockerfile', false],
  ['deploy/image/start-check.cjs', false],
  ['deploy/image/offline-telegram.cjs', false],
];

/** HOLD or PASS from path_is_held() of the controller `script`. */
function bashVerdict(script: string, path: string): string {
  const fn = execFileSync('sed', ['-n', '/^path_is_held() {/,/^}/p', script], { encoding: 'utf8' });
  return spawnSync('bash', ['-c', `${fn}\npath_is_held "$1" && echo HOLD || echo PASS`, '_', path],
    { encoding: 'utf8' }).stdout.trim();
}

describe('isHoldPath', () => {
  it.each([...TABLE_COMMON, ...TABLE_IMAGE])('%s → %s', (path, held) => {
    expect(isHoldPath(path)).toBe(held);
  });

  // The deployers' bash predicates are the authority; this copy exists only so the merger sees the
  // hold before pressing the button. Lists that drift apart make the title lie, so every row is
  // asked of each predicate it belongs to.
  it.each(TABLE_COMMON)('agrees with path_is_held in deploy/autodeploy.sh for %s', (path, held) => {
    expect(bashVerdict(AUTODEPLOY, path)).toBe(held ? 'HOLD' : 'PASS');
  });

  it.each([...TABLE_COMMON, ...TABLE_IMAGE])('agrees with path_is_held in deploy/image/autodeploy.sh for %s', (path, held) => {
    expect(bashVerdict(IMAGE_AUTODEPLOY, path)).toBe(held ? 'HOLD' : 'PASS');
  });

  // Stage «б»: the installed flat controller keeps deploying; the image deployer's files are not its holds.
  it.each(TABLE_IMAGE)('deploy/autodeploy.sh does not hold the image deployer\'s %s', (path) => {
    expect(bashVerdict(AUTODEPLOY, path)).toBe('PASS');
  });
});

describe('checkHold', () => {
  it('passes an ordinary PR', () => {
    expect(checkHold({ title: 'feat: x', labels: [], paths: ['src/a.ts'] }))
      .toEqual({ ok: true, held: [], problems: [] });
  });

  it('passes a marked and labelled PR that touches a hold path', () => {
    expect(checkHold({ title: '[deploy:hold] fix(deploy): x', labels: ['deploy:hold'], paths: ['deploy/rsync-filter'] }))
      .toEqual({ ok: true, held: ['deploy/rsync-filter'], problems: [] });
  });

  it('fails a hold path without the title marker, naming the paths', () => {
    const r = checkHold({ title: 'fix(deploy): x', labels: ['deploy:hold'], paths: ['src/a.ts', 'deploy/sudoers.d/warsaw-beer-bot'] });
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([
      'the title has no [deploy:hold] marker but the label is set',
      'hold paths changed without a [deploy:hold] title: deploy/sudoers.d/warsaw-beer-bot — prefix the title with [deploy:hold], add the deploy:hold label, and list the host steps in the PR body',
    ]);
  });

  it('fails a marker without the label', () => {
    expect(checkHold({ title: '[deploy:hold] x', labels: [], paths: [] }).problems)
      .toEqual(['the title carries [deploy:hold] but the deploy:hold label is missing']);
  });

  it('fails a label without the marker, even when no hold path changed', () => {
    expect(checkHold({ title: 'x', labels: ['deploy:hold'], paths: [] }).problems)
      .toEqual(['the title has no [deploy:hold] marker but the label is set']);
  });

  it('accepts a hold with no hold path (an .env key or a preflight has no path)', () => {
    expect(checkHold({ title: '[deploy:hold] feat: needs NEW_KEY in .env', labels: ['deploy:hold'], paths: ['src/a.ts'] }))
      .toEqual({ ok: true, held: [], problems: [] });
  });

  it('only a marker at the very start counts', () => {
    expect(checkHold({ title: 'fix [deploy:hold] x', labels: ['deploy:hold'], paths: [] }).ok).toBe(false);
  });
});

describe('deploy-hold-check CLI', () => {
  function cli(title: string, labels: string[], paths: string): { code: number | null; out: string } {
    const r = spawnSync('npx', ['tsx', CLI], {
      input: paths, encoding: 'utf8',
      env: { ...process.env, PR_TITLE: title, PR_LABELS: JSON.stringify(labels) },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  }

  it('exits 1 and prints the problems', () => {
    const r = cli('fix: x', [], 'deploy/rsync-filter\n');
    expect(r.code).toBe(1);
    expect(r.out).toContain('hold paths changed without a [deploy:hold] title: deploy/rsync-filter');
  });

  it('exits 0 for a correctly held PR', () => {
    expect(cli('[deploy:hold] x', ['deploy:hold'], 'deploy/rsync-filter\n').code).toBe(0);
  });

  it('exits 2 when PR_LABELS is not a JSON array of strings', () => {
    const r = spawnSync('npx', ['tsx', CLI], { input: '', encoding: 'utf8', env: { ...process.env, PR_TITLE: 'x', PR_LABELS: 'nope' } });
    expect(r.status).toBe(2);
  });

  it('exits 2 on an empty path list: a PR always changes something, so empty means the diff failed', () => {
    const r = cli('fix: x', [], '');
    expect(r.code).toBe(2);
    expect(r.out).toContain('no changed paths on stdin');
  });
});

describe('deploy-hold workflow', () => {
  // A rename would otherwise report only its destination, hiding a held source.
  it('feeds the check a diff with rename detection off', () => {
    const wf = readFileSync(resolve(__dirname, '../../.github/workflows/deploy-hold.yml'), 'utf8');
    expect(wf).toContain('run: git diff --no-renames --name-only HEAD^1 HEAD | npx tsx scripts/autodeploy/deploy-hold-check.ts');
  });
});


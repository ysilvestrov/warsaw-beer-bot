import { describe, expect, it } from 'vitest';
import { decide, parseCanModify, report } from './maintainer-edits.js';

const BASE = 'ysilvestrov/warsaw-beer-bot';
const FORK = 'contributor/warsaw-beer-bot';

describe('decide', () => {
  it('skips a PR whose head lives in the base repository', () => {
    expect(decide({ baseRepo: BASE, headRepo: BASE, headOwnerType: 'User', canModify: false }).verdict).toBe('skip');
  });

  it('passes a fork PR that allows maintainer edits', () => {
    expect(decide({ baseRepo: BASE, headRepo: FORK, headOwnerType: 'User', canModify: true }).verdict).toBe('pass');
  });

  it('fails a personal-fork PR that does not allow maintainer edits', () => {
    expect(decide({ baseRepo: BASE, headRepo: FORK, headOwnerType: 'User', canModify: false }).verdict).toBe('fail');
  });

  it('exempts an organization fork, whose author cannot enable the option', () => {
    expect(decide({ baseRepo: BASE, headRepo: FORK, headOwnerType: 'Organization', canModify: false }).verdict).toBe('exempt');
  });

  it('fails a PR whose fork was deleted', () => {
    expect(decide({ baseRepo: BASE, headRepo: null, headOwnerType: null, canModify: false }).verdict).toBe('fail');
  });

  it('fails when the live flag could not be read', () => {
    expect(decide({ baseRepo: BASE, headRepo: FORK, headOwnerType: 'User', canModify: null }).verdict).toBe('fail');
  });

  it('tells the contributor what to do, including what the option grants', () => {
    const { message } = decide({ baseRepo: BASE, headRepo: FORK, headOwnerType: 'User', canModify: false });
    expect(message).toBe(
      'Enable "Allow edits by maintainers" in the right-hand column of this pull request, then press '
      + '"Re-run failed jobs" (or push a commit). On a fork with workflows the option also lets maintainers '
      + 'edit those workflows and so reach the fork\'s Actions secrets: keep no secrets in the fork. See CONTRIBUTING.md.',
    );
  });
});

describe('parseCanModify', () => {
  it('reads the API booleans', () => {
    expect([parseCanModify('true'), parseCanModify('false')]).toEqual([true, false]);
  });

  it('treats an empty or unexpected value as unknown', () => {
    expect([parseCanModify(''), parseCanModify('null'), parseCanModify(undefined)]).toEqual([null, null, null]);
  });
});

describe('report', () => {
  it('maps each verdict to a GitHub annotation and an exit code', () => {
    expect([
      report({ verdict: 'skip', message: 'm' }),
      report({ verdict: 'pass', message: 'm' }),
      report({ verdict: 'exempt', message: 'm' }),
      report({ verdict: 'fail', message: 'm' }),
    ]).toEqual([
      { line: 'skip: m', exitCode: 0 },
      { line: 'pass: m', exitCode: 0 },
      { line: '::notice::m', exitCode: 0 },
      { line: '::error::m', exitCode: 1 },
    ]);
  });
});

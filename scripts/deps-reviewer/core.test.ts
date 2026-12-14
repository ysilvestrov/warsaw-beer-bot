import { describe, expect, test } from 'vitest';
import {
  MARKER_PREFIX,
  bumpKind,
  checksState,
  ecosystemOf,
  fixBranch,
  fixEligible,
  gateOutcome,
  needsReview,
  parseFixBranch,
  parseMarker,
  reconcile,
  renderMarker,
  type Marker,
} from './core';

const marker: Marker = { head: 'abc1234', checks: { ci: 'success', review: 'pending' }, attempt: 'none' };

describe('renderMarker / parseMarker', () => {
  test('round trip: text above, the marker on the last line, trailing whitespace', () => {
    expect(parseMarker('x\n' + renderMarker(marker) + '\n  \n')).toEqual(marker);
  });
  test('text after the marker: it is not the last line, so it is not read', () => {
    expect(parseMarker('x\n' + renderMarker(marker) + '\ny')).toBeNull();
  });
  test('a comment that only quotes a marker in a fence, with no marker of its own at the end, gives null', () => {
    expect(parseMarker('```\n' + renderMarker(marker) + '\n```\nрозбір без маркера')).toBeNull();
  });
  test('a check name containing the comment closer round-trips, and the rendered marker closes only at its end', () => {
    const tricky: Marker = { head: 'abc1234', checks: { 'build --> publish': 'success' }, attempt: 'pr' };
    const s = renderMarker(tricky);
    expect(s.indexOf('-->')).toBe(s.length - 3);
    expect(parseMarker(s)).toEqual(tricky);
  });
  test('rendered marker starts with the prefix and ends with the closer', () => {
    const s = renderMarker(marker);
    expect(s.startsWith(MARKER_PREFIX)).toBe(true);
    expect(s.endsWith(' -->')).toBe(true);
  });
  test('no marker gives null', () => {
    expect(parseMarker('без маркера')).toBeNull();
  });
  test('empty body gives null', () => {
    expect(parseMarker('')).toBeNull();
  });
  test('wrong field type gives null', () => {
    expect(parseMarker(MARKER_PREFIX + '{"head":1} -->')).toBeNull();
  });
  test('a retry marker round-trips', () => {
    const retry: Marker = { head: 'abc1234', checks: { ci: 'success' }, attempt: 'retry' };
    expect(parseMarker(renderMarker(retry))).toEqual(retry);
  });
  test('unknown attempt gives null', () => {
    expect(parseMarker(MARKER_PREFIX + '{"head":"a","checks":{},"attempt":"maybe"} -->')).toBeNull();
  });
  test('broken JSON gives null', () => {
    expect(parseMarker(MARKER_PREFIX + '{"head": -->')).toBeNull();
  });
  test('non-string check value gives null', () => {
    expect(parseMarker(MARKER_PREFIX + '{"head":"a","checks":{"ci":1},"attempt":"none"} -->')).toBeNull();
  });
  test('unterminated marker gives null', () => {
    expect(parseMarker(MARKER_PREFIX + '{"head":"a","checks":{},"attempt":"none"}')).toBeNull();
  });
  test('the last marker wins: a marker quoted above the real one cannot forge the state', () => {
    const last: Marker = { head: 'def', checks: {}, attempt: 'failed' };
    expect(parseMarker(renderMarker(marker) + '\n' + renderMarker(last))).toEqual(last);
  });
});

describe('checksState', () => {
  test('null conclusion is pending', () => {
    expect(checksState([{ id: 1, name: 'ci', conclusion: null }, { id: 2, name: 'image', conclusion: 'success' }])).toEqual({
      ci: 'pending',
      image: 'success',
    });
  });
  test('empty list gives empty object', () => {
    expect(checksState([])).toEqual({});
  });
  test('duplicate names in the API order (newest first): the run with the highest id wins', () => {
    expect(
      checksState([
        { id: 30, name: 'deploy-hold', conclusion: 'success' },
        { id: 20, name: 'ci', conclusion: null },
        { id: 10, name: 'deploy-hold', conclusion: 'failure' },
        { id: 5, name: 'ci', conclusion: 'failure' },
      ]),
    ).toEqual({ 'deploy-hold': 'success', ci: 'pending' });
  });
  test('duplicate names in ascending order: the highest id still wins', () => {
    expect(
      checksState([
        { id: 1, name: 'ci', conclusion: 'failure' },
        { id: 2, name: 'ci', conclusion: 'success' },
      ]),
    ).toEqual({ ci: 'success' });
  });
  test('keys keep the order of first appearance', () => {
    expect(
      Object.keys(checksState([
        { id: 3, name: 'b', conclusion: 'success' },
        { id: 2, name: 'a', conclusion: 'success' },
        { id: 1, name: 'b', conclusion: 'failure' },
      ])),
    ).toEqual(['b', 'a']);
  });
  test('a check named __proto__ is an own key and survives JSON', () => {
    const out = checksState([{ id: 1, name: '__proto__', conclusion: 'success' }]);
    expect(Object.keys(out)).toEqual(['__proto__']);
    expect(JSON.stringify(out)).toBe('{"__proto__":"success"}');
  });
});

describe('needsReview', () => {
  test('no previous marker', () => {
    expect(needsReview(null, 'abc1234', { ci: 'success', review: 'pending' })).toBe(true);
  });
  test('same head and checks', () => {
    expect(needsReview(marker, 'abc1234', { review: 'pending', ci: 'success' })).toBe(false);
  });
  test('different head', () => {
    expect(needsReview(marker, 'zzz', marker.checks)).toBe(true);
  });
  test('pending turned into success on the same head', () => {
    const prev: Marker = { head: 'h', checks: { ci: 'pending' }, attempt: 'none' };
    expect(needsReview(prev, 'h', { ci: 'success' })).toBe(true);
  });
  test('a new check appeared', () => {
    const prev: Marker = { head: 'h', checks: { ci: 'success' }, attempt: 'none' };
    expect(needsReview(prev, 'h', { ci: 'success', image: 'pending' })).toBe(true);
  });
  test('a check disappeared', () => {
    const prev: Marker = { head: 'h', checks: { ci: 'success', image: 'success' }, attempt: 'none' };
    expect(needsReview(prev, 'h', { ci: 'success' })).toBe(true);
  });
  test('empty checks on both sides', () => {
    const prev: Marker = { head: 'h', checks: {}, attempt: 'none' };
    expect(needsReview(prev, 'h', {})).toBe(false);
  });
  test('a retry marker means review even with the same head and checks', () => {
    const prev: Marker = { head: 'h', checks: { ci: 'success' }, attempt: 'retry' };
    expect(needsReview(prev, 'h', { ci: 'success' })).toBe(true);
  });
});

describe('ecosystemOf', () => {
  test.each([
    ['dependabot/npm_and_yarn/root-prod-05e1ef5649', 'root-npm'],
    ['dependabot/npm_and_yarn/extension/extension-dev-0123abcd', 'extension-npm'],
    ['dependabot/docker/node-24', 'docker'],
    ['dependabot/github_actions/actions/checkout-5', 'github-actions'],
    ['dependabot/pip/requests-2', 'unknown'],
    ['claude/deps-1', 'unknown'],
    ['', 'unknown'],
  ])('%s -> %s', (ref, expected) => {
    expect(ecosystemOf(ref)).toBe(expected);
  });
});

describe('bumpKind', () => {
  test.each([
    ['3.0.11', '4.6.0', 'major'],
    ['0.117.1', '0.120.0', 'major'],
    ['0.0.3', '0.0.4', 'major'],
    ['8.3.2', '8.3.5', 'patch'],
    ['18.1.3', '18.2.0', 'minor'],
    ['v2', 'v4', 'unknown'],
    ['v1.2.3', 'v1.2.4', 'patch'],
    ['2.1.0', '3.5.0-rc.1', 'major'],
    ['1.2.3', '1.2.4+build.7', 'patch'],
    ['0.1.2', '0.1.3', 'patch'],
    ['', '1.0.0', 'unknown'],
    ['1.0.0', 'latest', 'unknown'],
    ['1.2.3', '1.2.3', 'unknown'],
    ['1.2.3', '2.0.0-', 'unknown'],
    ['1.2.3', '2.0.0+', 'unknown'],
    ['1.2.3', '2.0.0-rc.1+build.5', 'major'],
  ])('%s -> %s is %s', (from, to, expected) => {
    expect(bumpKind(from, to)).toBe(expected);
  });
});

describe('gateOutcome', () => {
  test.each([
    ['some log\nGATE: PASS\n', 'pass'],
    ['log\nGATE: FAIL test\n', 'code'],
    ['log\nGATE: FAIL typecheck\n', 'code'],
    ['log\nGATE: FAIL build\n', 'code'],
    ['GATE: FAIL preflight\n', 'infra'],
    ['', 'infra'],
    ['   \n\n', 'infra'],
    ['npm error code ERESOLVE\nconflict\nGATE: FAIL ci', 'code'],
    ['npm error code ENOTFOUND\nGATE: FAIL ci', 'infra'],
    ['npm error code EAI_AGAIN\nGATE: FAIL ci', 'infra'],
    ['npm error code ETIMEDOUT\nGATE: FAIL ci', 'infra'],
    ['npm error code ECONNRESET\nGATE: FAIL ci', 'infra'],
    ['npm error code ECONNREFUSED\nGATE: FAIL ci', 'infra'],
    ['npm error code E503\nGATE: FAIL ci', 'infra'],
    ['npm error code E403\nGATE: FAIL ci', 'infra'],
    ['npm error code E429\nGATE: FAIL ci', 'infra'],
    ['npm error code EHOSTUNREACH\nGATE: FAIL ci', 'infra'],
    ['npm error errno EHOSTUNREACH\nGATE: FAIL ci', 'infra'],
    ['npm error code E4030\nGATE: FAIL ci', 'code'],
    ['npm error code E404\nGATE: FAIL ci', 'code'],
    ['npm error code E40\nGATE: FAIL ci', 'code'],
    ['GATE: FAIL ci', 'code'],
    ['GATE: PASS\nщось після', 'infra'],
    ['GATE: FAIL unknown-stage', 'infra'],
    ['npm ERR! code E503\nGATE: FAIL ci', 'infra'],
    ['npm ERR! code E429\nGATE: FAIL ci', 'infra'],
    ['npm ERR! code ERESOLVE\nGATE: FAIL ci', 'code'],
    ['npm error code ENOSPC\nGATE: FAIL ci', 'infra'],
    ['Error: ENOSPC: no space left on device, write\nGATE: FAIL build', 'infra'],
    ['Error: ENOSPC: no space left on device\nGATE: FAIL test', 'infra'],
  ])('%j is %s', (stdout, expected) => {
    expect(gateOutcome(stdout)).toBe(expected);
  });
});

describe('fixEligible', () => {
  const base = {
    ecosystem: 'root-npm' as const,
    kinds: ['minor' as const, 'major' as const],
    ciFailed: true,
    breakingHitsOurCode: false,
    attempt: 'none' as const,
  };
  test('eligible case', () => {
    expect(fixEligible(base)).toBe(true);
  });
  test('breaking change hitting our code is enough without CI failure', () => {
    expect(fixEligible({ ...base, ciFailed: false, breakingHitsOurCode: true })).toBe(true);
  });
  test('extension ecosystem is comment-only', () => {
    expect(fixEligible({ ...base, ecosystem: 'extension-npm' })).toBe(false);
  });
  test('docker is comment-only', () => {
    expect(fixEligible({ ...base, ecosystem: 'docker' })).toBe(false);
  });
  test('no major bump', () => {
    expect(fixEligible({ ...base, kinds: ['minor', 'patch'] })).toBe(false);
  });
  test('empty kinds', () => {
    expect(fixEligible({ ...base, kinds: [] })).toBe(false);
  });
  test('neither CI failure nor breaking hit', () => {
    expect(fixEligible({ ...base, ciFailed: false, breakingHitsOurCode: false })).toBe(false);
  });
  test('a retry is eligible like none', () => {
    expect(fixEligible({ ...base, attempt: 'retry' })).toBe(true);
  });
  test('previous attempt failed', () => {
    expect(fixEligible({ ...base, attempt: 'failed' })).toBe(false);
  });
  test('fix PR already exists', () => {
    expect(fixEligible({ ...base, attempt: 'pr' })).toBe(false);
  });
});

describe('fix branch', () => {
  test('fixBranch', () => {
    expect(fixBranch(1111)).toBe('claude/deps-1111');
  });
  test('parseFixBranch accepts the form', () => {
    expect(parseFixBranch('claude/deps-1111')).toBe(1111);
  });
  test.each(['claude/deps-0', 'claude/deps-12a', 'claude/issue-5-x', 'claude/deps-', 'xclaude/deps-5', 'claude/deps-05'])(
    'parseFixBranch(%s) is null',
    (ref) => {
      expect(parseFixBranch(ref)).toBeNull();
    },
  );
});

describe('reconcile', () => {
  test('open source keeps', () => {
    expect(reconcile({ state: 'open', merged: false })).toBe('keep');
  });
  test('merged source closes as merged', () => {
    expect(reconcile({ state: 'closed', merged: true })).toBe('close-merged');
  });
  test('closed unmerged source closes as superseded', () => {
    expect(reconcile({ state: 'closed', merged: false })).toBe('close-superseded');
  });
});

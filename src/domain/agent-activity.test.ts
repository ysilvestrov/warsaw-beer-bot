import { agentBranch, classifyPull, closingComment, recordAgent, type RawComment, type RawPull } from './agent-activity';

const REPO = 'ysilvestrov/warsaw-beer-bot';
const OWNER = 'ysilvestrov';

test.each([
  ['claude/issue-964-spec', { agent: 'claude', issue: 964, kind: 'spec' }],
  ['agy/issue-961-spec-2', { agent: 'agy', issue: 961, kind: 'spec' }],
  ['claude/issue-896-spec-3', { agent: 'claude', issue: 896, kind: 'spec' }],
  ['claude/issue-942-decision', { agent: 'claude', issue: 942, kind: 'decision' }],
  ['claude/issue-942-decision-12', { agent: 'claude', issue: 942, kind: 'decision' }],
  ['claude/issue-942-decision-99', { agent: 'claude', issue: 942, kind: 'decision' }],
  ['claude/issue-964-colon-series-abv', { agent: 'claude', issue: 964, kind: 'pr' }],
  ['claude/issue-964-parser-design-spec', { agent: 'claude', issue: 964, kind: 'pr' }],
  ['agy/issue-953-anniversary-y-token', { agent: 'agy', issue: 953, kind: 'pr' }],
  ['agy/issue-953-anniversary-token-3', { agent: 'agy', issue: 953, kind: 'pr' }],
  ['claude/issue-964-specs-reader', { agent: 'claude', issue: 964, kind: 'pr' }],
])('%s is an agent branch %j', (ref, expected) => {
  expect(agentBranch(ref)).toEqual({ ...expected, firstLine: `triage-fixer: PR агента для issue #${expected.issue}` });
});

test('the weekly pack is a decision branch of Claude without an issue', () => {
  expect(agentBranch('claude/decisions-2026-12-28'))
    .toEqual({ agent: 'claude', issue: null, kind: 'decision', firstLine: 'triage-fixer: тижневі рішення 2026-12-28' });
});

test.each([
  'claude/issue-0-spec',
  'claude/issue-1234567890-spec',
  'claude/issue-1-decision-1',
  'claude/issue-1-decision-100',
  'claude/issue-964-spec-4',
  'claude/issue-964-spec-foo',
  'claude/issue-964-decision-foo',
  'claude/issue-964-single',
  'claude/issue-964-a-b-c-d-e',
  'claude/issue-0x-foo-bar',
  'claude/agent-daily-metrics-spec',
  'agy/agent-mcp-spec',
  'feature/issue-964-spec',
  'claude/issue-964-Fix-it',
  'agy/decisions-2026-12-28',
  'claude/decisions-2026-02-30',
  'claude/decisions-2026-13-01',
  'claude/decisions-2026-12-28-2',
  'claude/decisions-YYYY-MM-DD',
])('%s is not an agent branch', (ref) => {
  expect(agentBranch(ref)).toBeNull();
});

const pull = (over: Partial<RawPull> & { ref: string }): RawPull => ({
  number: 1091, created_at: '2026-12-12T13:15:00Z',
  head: { ref: over.ref, repo: { full_name: REPO } },
  user: { login: OWNER }, body: 'triage-fixer: PR агента для issue #964\n\nRefs #964',
  ...over,
});

test('a Claude PR needs the record check; its kind comes from the branch', () => {
  expect(classifyPull(pull({ ref: 'claude/issue-964-colon-series-abv' }), REPO))
    .toEqual({ agent: 'claude', kind: 'pr', needsRecordCheck: true });
});

test('an AGY PR is decided by the pull alone', () => {
  expect(classifyPull(pull({ ref: 'agy/issue-964-spec', user: { login: 'wbb-triage-fixer[bot]' } }), REPO))
    .toEqual({ agent: 'agy', kind: 'spec', needsRecordCheck: false });
});

test('a CRLF first line still counts', () => {
  expect(classifyPull(pull({ ref: 'claude/issue-964-decision', body: 'triage-fixer: PR агента для issue #964\r\nx' }), REPO))
    .toEqual({ agent: 'claude', kind: 'decision', needsRecordCheck: true });
});

test('a weekly pack counts as a decision when its first line names the date of its branch', () => {
  const pack = (body: string) => classifyPull(pull({ ref: 'claude/decisions-2026-12-28', body }), REPO);
  expect([pack('triage-fixer: тижневі рішення 2026-12-28\nx'), pack('triage-fixer: тижневі рішення 2026-12-21'), pack('triage-fixer: PR агента для issue #964')])
    .toEqual([{ agent: 'claude', kind: 'decision', needsRecordCheck: true }, null, null]);
});

test.each([
  ['the first line names another issue', pull({ ref: 'claude/issue-964-spec', body: 'triage-fixer: PR агента для issue #963' })],
  ['the first line is missing', pull({ ref: 'claude/issue-964-spec', body: 'Refs #964' })],
  ['the body is empty', pull({ ref: 'claude/issue-964-spec', body: null })],
  ['the head is a fork', pull({ ref: 'claude/issue-964-spec', head: { ref: 'claude/issue-964-spec', repo: { full_name: 'someone/warsaw-beer-bot' } } })],
  ['the head repo is gone', pull({ ref: 'claude/issue-964-spec', head: { ref: 'claude/issue-964-spec', repo: null } })],
  ['a claude branch by someone else', pull({ ref: 'claude/issue-964-spec', user: { login: 'wbb-triage-fixer[bot]' } })],
  ['an agy branch by the owner', pull({ ref: 'agy/issue-964-spec' })],
  ['no agent branch', pull({ ref: 'claude/agent-daily-metrics' })],
])('not an agent PR: %s', (_why, pr) => {
  expect(classifyPull(pr, REPO)).toBeNull();
});

test.each([
  [{ user: { login: OWNER }, author_association: 'OWNER', performed_via_github_app: { slug: 'claude' } }, 'claude'],
  [{ user: { login: 'wbb-triage-fixer[bot]' }, author_association: 'NONE', performed_via_github_app: { slug: 'wbb-triage-fixer' } }, 'agy'],
  [{ user: { login: OWNER }, author_association: 'OWNER', performed_via_github_app: null }, null],
  [{ user: { login: OWNER }, author_association: 'CONTRIBUTOR', performed_via_github_app: { slug: 'claude' } }, null],
  [{ user: { login: 'someone' }, author_association: 'NONE', performed_via_github_app: { slug: 'claude' } }, null],
  [{ user: { login: 'wbb-triage-fixer[bot]' }, author_association: 'NONE', performed_via_github_app: null }, null],
  [{ user: null, author_association: 'NONE', performed_via_github_app: { slug: 'claude' } }, null],
])('record %j belongs to %s', (rec, expected) => {
  expect(recordAgent(rec, OWNER)).toBe(expected);
});

const comment = (over: Partial<RawComment>): RawComment => ({
  created_at: '2026-12-12T09:04:49Z',
  issue_url: `https://api.github.com/repos/${REPO}/issues/896`,
  body: '**triage-fixer: закриття**\n\nМерж-коміт …',
  user: { login: OWNER }, author_association: 'OWNER', performed_via_github_app: { slug: 'claude' },
  ...over,
});

test('a closing comment names its agent and issue', () => {
  expect(closingComment(comment({}), OWNER)).toEqual({ agent: 'claude', issue: 896 });
  expect(closingComment(comment({
    user: { login: 'wbb-triage-fixer[bot]' }, author_association: 'NONE', performed_via_github_app: { slug: 'wbb-triage-fixer' },
    issue_url: `https://api.github.com/repos/${REPO}/issues/927`,
  }), OWNER)).toEqual({ agent: 'agy', issue: 927 });
});

test.each([
  ['another header', comment({ body: '**triage-fixer: дочірнє issue закрито**\n…' })],
  ['the header quoted later in the body', comment({ body: 'Цитую:\n**triage-fixer: закриття**' })],
  ['the owner by hand', comment({ performed_via_github_app: null })],
  ['an empty body', comment({ body: null })],
  ['the header followed by more text on its line', comment({ body: '**triage-fixer: закриття** скасовано\n…' })],
])('not a closing comment: %s', (_why, c) => {
  expect(closingComment(c, OWNER)).toBeNull();
});

test('the repository and the owner compare case-insensitively (GITHUB_REPO typed in another case)', () => {
  expect(classifyPull(pull({ ref: 'claude/issue-964-spec' }), 'YSilvestrov/Warsaw-Beer-Bot'))
    .toEqual({ agent: 'claude', kind: 'spec', needsRecordCheck: true });
  expect(recordAgent({ user: { login: OWNER }, author_association: 'OWNER', performed_via_github_app: { slug: 'claude' } }, 'YSilvestrov'))
    .toBe('claude');
});

test('a closing comment whose issue_url does not end in an issue number is not counted', () => {
  expect(closingComment(comment({ issue_url: `https://api.github.com/repos/${REPO}/issues/` }), OWNER)).toBeNull();
  expect(closingComment(comment({ issue_url: `https://api.github.com/repos/${REPO}/issues/abc` }), OWNER)).toBeNull();
});

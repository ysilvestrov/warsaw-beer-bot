import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEPLOYED_EXIT_CODES, REFUSAL_EXIT_CODES, SETTLE_SECONDS } from './data-agent-client/cli';
import { STALE_VERDICT_FILE_MS } from '../src/jobs/adjudicate-apply';
import { isAllowedAgentBranch } from './agent-mcp/core';

// docs/agent/triage-fixer.md is the whole of what the cloud agent knows: it quotes exit codes,
// thresholds, npm scripts and labels that live in the code. A drift between the two would not fail
// anything the agent runs; it would make the agent act on a wrong number. These tests read the
// instruction's own tables by their row labels and compare them with the code's constants.

const root = path.resolve(__dirname, '..');
const instruction = readFileSync(path.join(root, 'docs/agent/triage-fixer.md'), 'utf8');
const packageScripts = Object.keys(
  (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts,
);

/** The second cell of the single table row whose first cell is exactly `label`. */
function secondCell(label: string): string {
  const rows = instruction.split('\n').filter((line) => line.startsWith(`| ${label} |`));
  expect(rows).toHaveLength(1);
  return rows[0].split('|')[2].trim();
}

// Driven by the code's own tables: a new refusal reason or a new `deployed` outcome fails here until
// the instruction has its row. The labels of the `deployed` rows are a Record over the code's keys,
// so a new key without a label fails the typecheck.
const deployedLabels: Record<keyof typeof DEPLOYED_EXIT_CODES, string> = {
  NOT_DEPLOYED: '`deployed`: не задеплоєно',
  NOT_PROVEN: '`deployed`: не доведено',
  NOT_SETTLED: '`deployed`: не устоялося',
};

test.each(Object.entries(REFUSAL_EXIT_CODES).map(([reason, code]) => [`\`${reason}\``, code] as const))(
  'the instruction gives the refusal row %s exit code %i',
  (label, code) => {
    expect(secondCell(label)).toBe(String(code));
  },
);

test.each(
  (Object.keys(DEPLOYED_EXIT_CODES) as (keyof typeof DEPLOYED_EXIT_CODES)[]).map((key) => [deployedLabels[key], DEPLOYED_EXIT_CODES[key]] as const),
)('the instruction gives the row %s exit code %i', (label, code) => {
  expect(secondCell(label)).toBe(String(code));
});

test('the instruction states the settle threshold the client enforces', () => {
  expect(secondCell('поріг «устоялось» (`SETTLE_SECONDS`)')).toBe(`${SETTLE_SECONDS} с`);
});

// The app marker is the only thing that tells the agent's writes from the owner's (both carry the
// owner's login): it is defined once, in env.sh, and every filter reads it from there.
test('the instruction defines AGENT_APP=claude exactly once', () => {
  expect(instruction.match(/\bAGENT_APP=claude(?![\w.-])/g)).toHaveLength(1);
});

test('the instruction defines no AGENT_APP value other than claude', () => {
  expect(instruction.match(/\bAGENT_APP=\S*/g)).toEqual(["AGENT_APP=claude'"]);
});

test('the variable table gives AGENT_APP the value claude, in whole', () => {
  expect(secondCell('`$AGENT_APP`')).toBe('`claude` (крок 1)');
});

test('the instruction states the verdict window the apply step enforces', () => {
  expect(secondCell('вікно застосування вердиктів (`STALE_VERDICT_FILE_MS`)')).toBe(`${STALE_VERDICT_FILE_MS / 3_600_000} години від \`probedAt\``);
});

// Document rules: these limits live only in the instruction (no code backs them; 600 s is the session
// shell tool's kill limit). The value pins them as change detectors; secondCell's length check pins
// that each is stated in exactly one table row.
test.each([
  ['найдовший один цикл очікування на передньому плані', '600 с'],
  ['найдовше очікування AI-рев\'ю', '1800 с'],
  ['найдовше очікування гейта', '1200 с'],
  ['найдовше очікування cross-review чи рецензента через CLI', '1800 с'],
  ['найдовше очікування довгої команди data-agent', '1200 с'],
  ['найдовше очікування коду 22 в одній сесії', '900 с'],
  ['повтор після коду 1', 'один, через 60 с'],
  ['повтори після `busy` (11)', 'не більше 3, 60 с між спробами'],
  ['разові `search` і `hydrate` поза реплеєм (`A`)', 'не більше 30 за прогін'],
  ['прогони гейта за прогін', 'не більше 3'],
  ['раунди розбору рев\'ю (AI-рев\'ю і рев\'ю власника разом) на один PR', 'не більше 2'],
  ['відкриті PR агента одночасно', 'не більше 3'],
  ['коментарі «чекає бюджету» на одну гілку', 'не більше 3'],
  ['спроби фіксу на одне issue', 'не більше 3'],
  ['спроби спеки на одне issue', 'не більше 3'],
  ['PR з рішеннями за прогін', 'не більше 1'],
  ['рішення в одному PR з рішеннями', 'не більше 5'],
  ['прогони, у яких `decide` для одного рішення не дав кінцевої відповіді', 'не більше 6'],
  ['гілки рішень на одне issue', 'не більше 99 (найбільший суфікс `-99`)'],
])('the instruction states the limit %s as %s', (label, value) => {
  expect(secondCell(label)).toBe(value);
});

// The one retry form: it repeats only the codes that mean "try again" (1 = unreachable, busy).
const retryLoop = instruction.split('\n').filter((line) => line.startsWith('n1=0; n11=0; while :;'));

test('the instruction writes the retry loop exactly once', () => {
  expect(retryLoop).toHaveLength(1);
});

test.each([
  ['1', '[ "$rc" -eq 1 ] && [ "$n1" -lt 1 ]'],
  [String(REFUSAL_EXIT_CODES.busy), `[ "$rc" -eq ${REFUSAL_EXIT_CODES.busy} ] && [ "$n11" -lt 3 ]`],
])('the retry loop repeats exit code %s', (_code, condition) => {
  expect(retryLoop.join('\n')).toContain(condition);
});

test('the retry loop prints the final exit code', () => {
  expect(retryLoop.join('\n')).toMatch(/done; echo "exit \$rc"$/);
});

// Protected paths: the table a reader sees and the pattern file the check greps with are one list.
const pathsSection = instruction.slice(instruction.indexOf('### Перевірка шляхів'), instruction.indexOf('### Звірка чотирьох значень'));
const protectedTable = [...pathsSection.matchAll(/^\| `([^`]+)` \| /gm)].map((m) => m[1]);
const heredoc = pathsSection.slice(
  pathsSection.indexOf("cat > /tmp/wbb-agent/protected.txt <<'EOF'\n") + "cat > /tmp/wbb-agent/protected.txt <<'EOF'\n".length,
  pathsSection.indexOf('\nEOF\n'),
);
const protectedPatterns = heredoc.split('\n').map((p) => new RegExp(p));

test('the protected-path table and the check\'s pattern file are the same list, in the same order', () => {
  expect(heredoc.split('\n')).toEqual(protectedTable);
});

// What the gate and CI run as their own machinery, and the documents the agent obeys: a branch that
// could edit one of these would decide its own verdict.
test.each([
  'CLAUDE.md', 'AGENTS.md', 'detent.json', 'docs/agent/triage-fixer.md', 'deploy/deploy.sh', '.github/workflows/ci.yml',
  '.claude/settings.json', '.detent/prompts/pr-review-find.md', 'scripts/cloud-agent/gate.sh', 'scripts/data-agent-client/cli.ts',
  'scripts/replay/cli.ts', 'src/data-agent/server.ts', 'scripts/ops/test_run.py', 'scripts/test-temp-runner.ts',
  'scripts/agent-instruction.test.ts', 'scripts/autodeploy/deploy-hold-check.ts', 'scripts/image-smoke.sh', 'package.json',
  'extension/package.json', 'package-lock.json', '.npmrc', 'extension/.npmrc', '.gitignore', 'vitest.config.ts',
  'extension/vitest.config.ts', 'tsconfig.json', 'tsconfig.scripts.json', 'extension/tsconfig.json', 'src/storage/migrations/0001.sql',
  'scripts/migrations/contract-lint.ts', 'src/storage/schema.ts',
  'scripts/decisions/lint.ts', 'src/domain/decision-file.ts', 'decisions/README.md', 'src/data-agent/merge-proof.ts',
])('the protected-path check matches %s', (file) => {
  expect(protectedPatterns.some((re) => re.test(file))).toBe(true);
});

// The decision files themselves are written by the agent: the directory as a whole is not protected.
test('the protected-path list does not protect the decisions directory as a whole', () => {
  expect(heredoc.split('\n')).not.toContain('^decisions/');
});

// The fix surface stays open: a protected list that matched these would stop every fix.
test.each(['src/domain/untappd-lookup.ts', 'src/domain/untappd-lookup.test.ts', 'spec.md', 'docs/superpowers/specs/2026-12/x-design.md',
  'decisions/2026-12-05-pin-37895.json'])(
  'the protected-path check leaves %s open',
  (file) => {
    expect(protectedPatterns.some((re) => re.test(file))).toBe(false);
  },
);

// Branch names: one pattern, defined in the Terms and used by the PR filter.
const branchPattern = /\*\*гілка агента\*\*[\s\S]*?`(\^claude\/[^`]+)`/.exec(instruction)![1];
const slugPattern = /\*\*`<slug>`\*\*[\s\S]*?рівно `([^`]+)`/.exec(instruction)![1];

test('the PR filter uses the branch pattern of the Terms', () => {
  expect(instruction).toContain(`test("${branchPattern}")`);
});

test.each([
  ['claude/issue-12-spec', true],
  ['claude/issue-12-spec-2', true],
  ['claude/issue-12-alias-pair', true],
  ['claude/issue-12-alias-pair-3', true],
  ['claude/issue-12-czech-grade-ten-lager', true],
  ['claude/issue-12-alias-pair-4', false],
  ['claude/issue-12-spec-4', false],
  ['claude/issue-12-alias', false],
  ['claude/issue-12-alias-pair-2-3', false],
  ['claude/issue-12-a-b-c-d-e', false],
  ['claude/issue-12-Alias-pair', false],
  ['claude/issue-x-alias-pair', false],
  ['claude/issue-203-decision', true],
  ['claude/issue-203-decision-2', true],
  ['claude/issue-203-decision-17', true],
  ['claude/issue-203-decision-99', true],
  ['claude/issue-203-decision-0', false],
  ['claude/issue-203-decision-1', false],
  ['claude/issue-203-decision-100', false],
  ['claude/issue-203-decision-2-3', false],
])('the branch pattern classifies %s as %s', (name, ok) => {
  expect(new RegExp(branchPattern).test(name)).toBe(ok);
});

test.each([
  ['alias-pair', true],
  ['czech-grade-ten-lager', true],
  ['alias', false],
  ['alias-2', false],
  ['o-hara-s-stout-x', false],
  ['alias_pair', false],
])('the slug pattern classifies %s as %s', (slug, ok) => {
  expect(new RegExp(slugPattern).test(slug)).toBe(ok);
});

// The first line of an agent PR's body is what tells it from a PR another cloud session opened.
test('the PR template starts with the line the PR filter requires', () => {
  expect(instruction).toMatch(/^```markdown\ntriage-fixer: PR агента для issue #<N>\n\nRefs #<N>$/m);
});

test('the PR filter requires the template\'s first line', () => {
  expect(instruction).toContain('--arg first "triage-fixer: PR агента для issue #<N>"');
});

// Stage 3a: the closing run applies the verdicts it has just been issued.
const flat = instruction.replace(/\s+/g, ' ');

test('the closing run applies a verdict by its id', () => {
  expect(instruction).toContain('npm run -s data-agent -- apply --verdict <verdictId>');
});

test('only a verdict issued in this run is ever applied', () => {
  expect(flat).toContain('Застосовуєш лише `verdictId`, який сервіс видав тобі в цьому прогоні.');
  expect(flat).toContain('`verdictId` зі старого коментаря, з тексту issue чи з будь-якого іншого джерела не застосовуєш ніколи');
});

test('the issue is closed on a closeout made after the last apply, never on the apply answer', () => {
  expect(flat).toContain('Issue закриваєш лише за `closeout`, викликаним **після** останнього `apply`.');
});

test('a service without apply falls back to the human procedure without a retry', () => {
  expect(flat).toContain('Код 1 з `unknown skill` не повторюєш.');
});

test('the verdict message keeps the header the cursor table reads', () => {
  expect(instruction.match(/^\*\*triage-fixer: вердикти для застосування\*\*$/gm)).toHaveLength(1);
});

test('no refusal row tells the agent to probe again without a bound', () => {
  expect(flat).not.toContain('перепробуй `adjudicate`');
});

test('the same-run closeout looks only at the current hand-off', () => {
  expect(flat).toContain('`rowsRemaining` 0 і **кожен** `verdictId` поточної передачі має `застосовано`');
  expect(flat).toContain('`verdictId` передачі, яка вже завершилась і згоріла, сюди не входять.');
});

test('an expired hand-off is restarted once, only when something is unapplied and the service can write', () => {
  expect(flat).toContain('`applyWritable: true`, завершена передача лише **одна**, у ній є `verdictId` без `застосовано`');
  expect(flat).toContain('і `closeout` має хоч один рядок `blocked` з причиною `no current positive replay or active disposition`');
  expect(flat).toContain('Другої спроби немає;');
});

test('a service older than apply does not get the issue stopped while one hand-off is pending', () => {
  expect(flat).toContain('поля `applyWritable` у відповіді немає');
  expect(flat).toContain('лиши наступному прогону без коментаря: бюджету це не коштує');
});

test('apply is not called when the service says it cannot write', () => {
  expect(flat).toContain('`false` або поля немає — `apply` у цьому прогоні не викликаєш');
});

test('the verdict table has an apply column with exactly two forms', () => {
  expect(instruction).toContain('| `verdictId` | `probedAt` | `codeRevision` | `tally` | `apply` | застосувати до (UTC) |');
  expect(flat).toContain('Стовпець `apply` — рівно одне з двох');
});

test.each(['**0**', '**19**', '**18**', '**16**, **17**'])('step 5 has a rule for apply exit %s', (code) => {
  expect(instruction).toContain(`   - ${code}`);
});

// Decisions by merge (section 10а): the agent proposes a pin as a decision PR and runs `decide` after
// the owner's merge. The PR path check is defined once, in the Terms, and used by the push check.
const decisionPathPattern = /\*\*PR з рішенням\*\*[\s\S]*?`(\^decisions\/[^`]+)`/.exec(instruction)![1];

test('the decision-PR path check greps with the pattern of the Terms', () => {
  expect(instruction).toContain(`grep -v -E '${decisionPathPattern}' /tmp/wbb-agent/changed.txt`);
});

test.each([
  ['decisions/2026-12-05-pin-37895.json', true],
  ['decisions/README.md', false],
  ['decisions/x/2026-12-05-pin-1.json', false],
  ['decisions/2026-12-05-pin-1.json.bak', false],
  ['src/x.ts', false],
])('the decision-PR path pattern classifies %s as %s', (file, ok) => {
  expect(new RegExp(decisionPathPattern).test(file)).toBe(ok);
});

test.each([
  '`target` — лише з відповіді `hydrate`',
  'код 1 від `decide` у прогоні не повторюється',
  'Один PR з рішеннями на прогін, не більше п\'яти рішень у PR',
  'Пункт діє й тоді, коли на issue стоїть `agent:needs-human`',
  'На порожньому наборі рядків issue не закриваєш',
  'Мердж дозволяє цей пін щоразу, коли стан збігається з файлом; щоб відкликати — видали файл окремим PR.',
  'не закриваєш PR — PR закриває лише власник',
])('the instruction states the decision rule: %s', (sentence) => {
  expect(flat).toContain(sentence);
});

test.each([
  'npm run -s data-agent -- decide --id <id>',
  'npm run -s data-agent -- hydrate --bids <bid>',
  'npm run -s decisions:lint -- --base origin/main',
])('the instruction runs %s', (command) => {
  expect(instruction).toContain(command);
});

// `decide` repeats only `busy`: an exit 1 may hide a write that happened, and the next run learns it
// from `already_applied` instead of spending another Untappd slot now.
const decideLoop = instruction.split('\n').filter((line) => line.startsWith('n11=0; while :; do npm run -s data-agent -- decide'));

test('the decide retry form exists once and repeats busy only', () => {
  expect(decideLoop).toHaveLength(1);
  expect(decideLoop[0]).toContain(`if [ "$rc" -eq ${REFUSAL_EXIT_CODES.busy} ] && [ "$n11" -lt 3 ]; then`);
  expect(decideLoop[0]).not.toContain('"$rc" -eq 1 ]');
});

// Every answer `decide` can give the client is classified exactly once: final, not yet, or stop. The
// reasons are the ones the service's decide skill can refuse with, named here (not derived) so a new
// reason the skill gains fails until it is classified.
const decideReasons = [
  'invalid_input', 'busy', 'circuit_open', 'budget_exhausted', 'unknown', 'db_not_writable',
  'decision_not_merged', 'decision_invalid', 'decision_stale', 'pin_would_not_hold', 'github_unavailable', 'target_unavailable',
] as const;
const decideTable = instruction.slice(
  instruction.indexOf('Кожен код `decide` класифіковано рівно один раз:'),
  instruction.indexOf('**Кінцева** відповідь — остаточна для цього рішення'),
);
const decideRows = [...decideTable.matchAll(/^ *\| (\d+) \| ([^|]+) \| (кінцева|ще не виконано|зупинка) \| /gm)]
  .map((m) => ({ code: Number(m[1]), answer: m[2], cls: m[3] }));
const classesByCode = new Map<number, Set<string>>();
for (const row of decideRows) classesByCode.set(row.code, (classesByCode.get(row.code) ?? new Set()).add(row.cls));

test('the decide table classifies exactly the codes decide can end with', () => {
  expect([...classesByCode.keys()].sort((a, b) => a - b)).toEqual(
    [0, 1, ...decideReasons.map((r) => REFUSAL_EXIT_CODES[r])].sort((a, b) => a - b),
  );
});

test.each([...classesByCode.entries()].map(([code, classes]) => [code, [...classes]] as const))(
  'decide exit %i has exactly one class',
  (_code, classes) => {
    expect(classes).toHaveLength(1);
  },
);

test.each(decideReasons.map((r) => [r, REFUSAL_EXIT_CODES[r]] as const))('the decide row for %s carries exit code %i', (reason, code) => {
  expect(decideRows.filter((row) => row.code === code).map((row) => row.answer)).toEqual([`\`${reason}\``]);
});

test.each([
  [0, 'кінцева'], [REFUSAL_EXIT_CODES.decision_not_merged, 'кінцева'], [REFUSAL_EXIT_CODES.decision_invalid, 'кінцева'],
  [REFUSAL_EXIT_CODES.decision_stale, 'кінцева'], [REFUSAL_EXIT_CODES.pin_would_not_hold, 'кінцева'],
  [REFUSAL_EXIT_CODES.github_unavailable, 'ще не виконано'], [REFUSAL_EXIT_CODES.target_unavailable, 'ще не виконано'],
  [REFUSAL_EXIT_CODES.circuit_open, 'ще не виконано'], [REFUSAL_EXIT_CODES.budget_exhausted, 'ще не виконано'],
  [REFUSAL_EXIT_CODES.busy, 'ще не виконано'], [REFUSAL_EXIT_CODES.db_not_writable, 'ще не виконано'], [1, 'ще не виконано'],
  [REFUSAL_EXIT_CODES.invalid_input, 'зупинка'], [REFUSAL_EXIT_CODES.unknown, 'зупинка'],
])('decide exit %i is classified as %s', (code, cls) => {
  expect([...classesByCode.get(code)!]).toEqual([cls]);
});

test('the decision report header appears exactly once as a template line', () => {
  expect(instruction.match(/^\*\*triage-fixer: рішення виконано\*\*$/gm)).toHaveLength(1);
});

// The label reconciliation of decisions runs on its own table; its rows are pinned by their state cell.
test.each([
  ['1', 'зупинка «рішення відхилено» (розділ 10а, крок 8)'],
  ['3', 'поставити `agent:decision-review`'],
  ['4', 'зняти `agent:decision-review`'],
  ['5', 'нічого'],
])('the decision reconciliation row %s acts: %s', (n, action) => {
  const rows = instruction.split('\n').filter((line) => line.startsWith(`| ${n} | `) && line.includes('рішен'));
  expect(rows).toHaveLength(1);
  expect(rows[0].split('|')[3].trim()).toBe(action);
});

const npmScripts = [...new Set([...instruction.matchAll(/npm run -s ([a-z][a-z0-9:-]*)/g)].map((m) => m[1]))].sort();

test('the instruction runs exactly these npm scripts', () => {
  expect(npmScripts).toEqual(['data-agent', 'decisions:lint', 'replay:diff', 'replay:issue', 'replay:issue-diff', 'replay:links']);
});

test.each(npmScripts)('npm script %s exists in package.json', (name) => {
  expect(packageScripts).toContain(name);
});

test('the instruction names exactly the four agent labels', () => {
  expect([...new Set(instruction.match(/\bagent:[a-z][a-z-]*/g))].sort()).toEqual(
    ['agent:decision-review', 'agent:in-progress', 'agent:needs-human', 'agent:spec-review'],
  );
});

test('the instruction never writes a closing keyword the GitHub way', () => {
  expect(instruction).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\s+#/i);
});

test('the PR template references the issue on a line of its own', () => {
  expect(instruction).toMatch(/^Refs #<N>$/m);
});

// The second executor (Antigravity through scripts/agent-mcp) shares the labels but not the branches.
// Two spellings: the matching one (term, jq filter) and the one that captures the issue number.
const otherAgentPatterns = [...new Set([...instruction.matchAll(/`?(\^agy\/issue-[^`"]+)[`"]/g)].map((m) => m[1]))].sort();

test('the other agent is told apart by one branch pattern, in a matching and a capturing spelling', () => {
  expect(otherAgentPatterns).toEqual(['^agy/issue-([0-9]+)-', '^agy/issue-[0-9]+-']);
});

test('the capturing spelling yields the issue number of an other-agent branch', () => {
  expect(new RegExp(otherAgentPatterns[0]).exec('agy/issue-919-spec')![1]).toBe('919');
});

test.each([
  ['agy/issue-919-spec', true, false],
  ['agy/issue-919-restauracja', true, false],
  ['claude/issue-732-spec', false, true],
  ['claude/issue-732-pinta-series-banner', false, true],
])('branch %s: other agent %s, this agent %s', (branch, other, own) => {
  expect(new RegExp(otherAgentPatterns[1]).test(branch)).toBe(other);
  expect(new RegExp(branchPattern).test(branch)).toBe(own);
});

test('a branch of the other agent is one its bridge may push', () => {
  expect(isAllowedAgentBranch('agy/issue-919-spec')).toBe(true);
});

test('the review-round replay is sized by the rows the issue has, not only by R', () => {
  expect(instruction.replace(/\s+/g, ' ')).toContain('Якщо `n` ≥ min(`R` з опису PR, `rowsTotal`)');
});

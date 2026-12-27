import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/storage/db';
import { upsertMatch } from '../src/storage/match_links';
import { upsertPub } from '../src/storage/pubs';
import { createSnapshot, insertTaps } from '../src/storage/snapshots';
import { migrate } from '../src/storage/schema';
import { seedBeer } from '../src/storage/seed-beer.testing';
import { makeTempDirectory } from './test-temp';
import { DEPLOYED_EXIT_CODES, REFUSAL_EXIT_CODES, SETTLE_SECONDS } from './data-agent-client/cli';
import { STALE_VERDICT_FILE_MS } from '../src/jobs/adjudicate-apply';
import { isAllowedAgentBranch } from './agent-mcp/core';
import { DECISION_ID_RE, parseDecisionFile } from '../src/domain/decision-file';
import { agentBranch } from '../src/domain/agent-activity';
import { hasCurrentRescueProof, isRescueInFlight, recordEnrichFailure } from '../src/storage/enrich_failures';
import { check as checkRemap } from './decisions/check-remap';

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
  ['decisions/2026-12-09-remap-511-1061.json', true],
  ['decisions/2026-12-28-remap-0-1061.json', true],
  ['decisions/2026-12-28-release-831.json', true],
  ['decisions/2026-12-28-release-0831.json', false],
  ['decisions/2026-12-09-remap-0511-1061.json', false],
  ['decisions/2026-12-09-remap-511.json', false],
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
  // #1078: after decisions the issue is closed by the agent itself, but never next to a stopped decision.
  'жодне рішення цього PR не скінчилося зупинкою — ні в цьому прогоні, ні в звіті цього PR (крок 6)',
  'issue, яке ти вже закривав і хтось відкрив знову, вдруге не закриваєш, навіть шляхом рішень',
  'Мердж дозволяє цей пін щоразу, коли стан збігається з файлом; щоб відкликати — видали файл окремим PR.',
  'не закриваєш PR — PR закриває лише власник',
  // Standing consent: the only thing between a pin undone by hand and its re-execution.
  '`decide` ніколи не викликаєш для файла, якого немає на `main`, і для рішення, яке вже має кінцеву відповідь у звіті (крок 6)',
  // A merged decision PR is never read as a fix: no label from the main table, no closing, no `deployed`.
  '(PR з рішенням і гілки рішень сюди не входять: «завершено» для них читається з власного коментаря, ніколи з мітки)',
  'змерджений PR з рішенням сюди не потрапляє ніколи (з ним на хост нічого не їде, і `deployed` відповідав би 20 завжди)',
  'Змерджений PR з рішенням сюди не потрапляє ніколи: з ним на хост нічого не їде, і `deployed` відповідав би 20 завжди;',
  // The budget bound of a run and the two stops that end the retries of one decision.
  'Перший код, крім 0, 23, 24, 25, 26 і 28, обриває виклики `decide` цього прогону',
  'Якщо в звіті вже був `target_unavailable` для цього рішення з попереднього прогону — замість цього `зупинка: target_unavailable двічі (bid <target.bid>)`',
  'Коли `Спроб` досягає ліміту прогонів без кінцевої відповіді (розділ 2), відповідь стає `зупинка: <ліміт> прогонів без кінцевої відповіді (остання: <причина>)`',
  'Рішення, для якого в цьому прогоні `decide` не викликано, бо виклики обірвало раніше рішення (у звіті лишається попередня відповідь чи `не викликано`), — `Спроб` не росте.',
  '**редагує цей самий коментар**, а не пише новий',
  'Усі **нові** зупинки цього прогону (разом із зупинкою кроку 7; зупинку, яку вже записано в попередньому прогоні, не повторюєш) — **один** коментар-зупинка',
  // The pre-checks of a proposal: the agent never asks for consent the service would refuse.
  'Потрібно: рівно один рядок, `untappd_id` порожній, `abv` не порожній',
  '`active_dispositions` 0.',
  '`merged` без жодного лінку — не пропонуєш: сервіс відмовить `pin_would_not_hold`',
  'git -C /home/user/wbb-main ls-tree --name-only origin/main decisions/ | grep -E -- \'-pin-<beer_id>\\.json$\'',
  'Для issue немає **іншого** відкритого PR з рішенням (список розділу 3); у раунді кроку 4 PR, який переробляється, не рахується.',
  '[$r[] | select(.brewery == $c[0].brewery and .name == $c[0].name and .bid == $c[0].bid)] | length\' ``` Потрібно `0`; інше — пропозиції немає.',
  'Побудований файл (крок 2) проходить скрипт перевірки: `check: ok`. Лише тоді',
  // A redone decision replaces its file: two files for one row would both be merged, the old one run first.
  'Пройшли — **спершу прибери файл, який переробляєш**: `git -C /home/user/wt-<N> rm decisions/<старий id>.json`',
  'коли власник просить інший рядок — старий файл теж прибираєш',
  'Стару пару (рядок → старий bid) запиши рядком `Відхилено: <рядок>` у коментар розбору',
  'git -C /home/user/wt-<N> ls-files decisions/ | sed -n -E \'s/^decisions\\/[0-9]{4}-[0-9]{2}-[0-9]{2}-pin-([0-9]+)\\.json$/\\1/p\' | sort | uniq -d',
  'Обидва виводи мусять бути порожніми (кожен надрукований `beer_id` має в гілці два файли піна чи два файли перемапу з `<N>`, і мердж виконав би старий першим чи відмовив би в лінтері) — інакше зупинка з цим виводом і без пушу.',
  'і каже, що мердж цього PR усе одно виконав би кожен із них, тож PR треба закрити без мерджу',
  // A merged decision runs whatever the state of its issue; a closed issue is never reopened.
  'хоч би в якому стані було його issue (відкрите чи закрите)',
  'і по кожному **закритому** issue, у якого є змерджений PR з рішенням',
  '`closeout` не викликаєш і issue знову не відкриваєш ніколи',
  // The "do not touch" rows of the main table never block what answers the owner's own act on a decision PR.
  // Amendment 3: the owner's pin request is answered on such an issue too (item 1б).
  'Рядки цієї таблиці з дією «issue не брати й не чіпати» не зупиняють «Звірку рішень», пункт 1а, пункт 1б і розбір PR з рішенням у пункті 1: для такого issue агент робить лише це й більше нічого.',
  'Зупинки цієї таблиці (рядки 1 і 2), як і зупинки звірки міток, прогону не закінчують',
  // A file missing on main is final only once the merge commit is known to be on main.
  'git -C /home/user/wbb-main merge-base --is-ancestor <merge_commit_sha> origin/main',
])('the instruction states the decision rule: %s', (sentence) => {
  expect(flat).toContain(sentence);
});

// Item 1а sits right after item 1 and before closing: owner comments first, then merged decisions;
// the owner's pin requests (1б) come after merged decisions and before closing.
test('the order of work lists items 1а, 1б and 1в between items 1 and 2', () => {
  const order = instruction.slice(instruction.indexOf('Порядок (спека §4.2)'), instruction.indexOf('Новий PR (пункти 3 і 4)'));
  expect([...order.matchAll(/^ *([0-9]+[абв]?)\. /gm)].map((m) => m[1])).toEqual(['1', '1а', '1б', '1в', '2', '3', '4']);
});

// The rejected-pair check needs only brewery, name and bid: it runs before `hydrate` spends a call.
test('the rejected-pair check comes before the hydrate call', () => {
  const rejected = instruction.indexOf('   - Пару не відхилено раніше.');
  const hydrate = instruction.indexOf('   - Цільове пиво з Untappd — **один** виклик `hydrate`');
  expect([rejected > 0, hydrate > rejected]).toEqual([true, true]);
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
  ['2', 'зняти `agent:decision-review` і зупинка «мітка без PR агента» (без зняття мітки цей рядок спрацьовував би кожен прогін: таблиця діє й з `agent:needs-human`)'],
  ['3', 'поставити `agent:decision-review`'],
  ['4', 'зняти `agent:decision-review`'],
  ['5', 'нічого'],
])('the decision reconciliation row %s acts: %s', (n, action) => {
  const rows = instruction.split('\n').filter((line) => line.startsWith(`| ${n} | `) && line.includes('рішен'));
  expect(rows).toHaveLength(1);
  expect(rows[0].split('|')[3].trim()).toBe(action);
});

// The gate needs real ACL tools (the data-agent installer's tests); a session whose environment was
// set up before that requirement installs them itself.
test('the session start makes sure setfacl and getfacl exist before any gate', () => {
  const command = 'command -v setfacl >/dev/null && command -v getfacl >/dev/null || apt-get install -y acl > /tmp/wbb-agent/acl.log 2>&1; command -v setfacl && command -v getfacl';
  // Exactly once, and that one occurrence stands in section 2 (after its heading, before section 3).
  expect(instruction.split(command)).toHaveLength(2);
  expect(instruction.indexOf(command)).toBeGreaterThan(instruction.indexOf('## 2. Початок сесії'));
  expect(instruction.indexOf(command)).toBeLessThan(instruction.indexOf('## 3. Вибір роботи'));
});

// #1087: the marker no longer hides a row from the next probe, so the reason to hold back no-fix
// verdicts while a row is «не встановлено» is gone; the rule must not come back with its old cause.
test('no-fix verdicts are not held back because a marker would hide a row', () => {
  const flat = instruction.replace(/\s+/g, ' ');
  expect({
    rule: flat.includes('вердикти без фіксу не застосовуєш, якщо хоч один `unrescued` рядок'),
    cause: flat.includes('Ціна маркера'),
  }).toEqual({ rule: false, cause: false });
});

const npmScripts = [...new Set([...instruction.matchAll(/npm run -s ([a-z][a-z0-9:-]*)/g)].map((m) => m[1]))].sort();

test('the instruction runs exactly these npm scripts', () => {
  expect(npmScripts).toEqual(['data-agent', 'decisions:check-remap', 'decisions:lint', 'replay:diff', 'replay:issue', 'replay:issue-diff', 'replay:links']);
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

// The check script the agent writes from its heredoc decides whether a pin is proposed at all and
// names the reason of a `decision_stale`. A typo in it would make every proposal impossible, or print
// `check: ok` for a file the service refuses: it is run here, as written, against a database with the
// real schema.
const CHECK_OPEN = "cat > /tmp/wbb-agent/check-decision.cjs <<'EOF'\n";
const checkScript = instruction.slice(
  instruction.indexOf(CHECK_OPEN) + CHECK_OPEN.length,
  instruction.indexOf('\nEOF\n', instruction.indexOf(CHECK_OPEN)),
);

const CHECK_BREWERY = 'Brokreacja Brewery';
const CHECK_BID = 5039134;
const OWNED_BID = 6648348;

/** A migrated database: an orphan with two tap spellings, a row that owns OWNED_BID, a row already linked. */
function checkWorld() {
  const dir = makeTempDirectory('wbb-check-decision-');
  const db = openDb(path.join(dir, 'snapshot.db'));
  migrate(db);
  const seed = (brewery: string, name: string, abv: number | null, untappdId: number | null) => seedBeer(db, {
    untappd_id: untappdId, name, brewery, style: null, abv, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: brewery.toLowerCase(),
  });
  const orphan = seed(CHECK_BREWERY, 'TEST DRIVE', 0.5, null);
  upsertMatch(db, CHECK_BREWERY, 'TEST DRIVE', orphan, 0.9);
  upsertMatch(db, CHECK_BREWERY, 'TEST DRIVE ORANGE', orphan, 0.9);
  const owner = seed('Mad Brew', 'Tomatol: Bulgogi', 6.5, OWNED_BID);
  const linked = seed('Somebody Else', 'Another Beer', 5, 777);
  // A shop orphan: no ABV, no tap links (amendment 3: pinned only on the owner's request).
  const noAbv = seed('Pinta', 'Shop Beer', null, null);
  db.close();
  return { dir, orphan, owner, linked, noAbv };
}

type World = ReturnType<typeof checkWorld>;

const pinFile = (w: World) => ({
  kind: 'pin',
  id: `2026-12-05-pin-${w.orphan}`,
  issue: 203,
  beer: { id: w.orphan, brewery: CHECK_BREWERY, name: 'TEST DRIVE', abv: 0.5 },
  links: [{ ontapRef: 'TEST DRIVE', breweryRef: CHECK_BREWERY }, { ontapRef: 'TEST DRIVE ORANGE', breweryRef: CHECK_BREWERY }],
  target: { bid: CHECK_BID, brewery: 'Brokreacja', name: 'Test Drive' },
  outcome: { kind: 'set' },
});

test.each([
  ['a file that matches the row', 0, 'check: ok', (w: World) => pinFile(w)],
  ['a merge into the row that owns the bid', 0, 'check: ok', (w: World) => ({ ...pinFile(w), target: { ...pinFile(w).target, bid: OWNED_BID }, outcome: { kind: 'merged', canonicalId: w.owner } })],
  ['an ABV the row does not have', 1, 'check: beer.abv', (w: World) => ({ ...pinFile(w), beer: { ...pinFile(w).beer, abv: 0.6 } })],
  ['a tap spelling missing from the links', 1, 'check: links', (w: World) => ({ ...pinFile(w), links: [pinFile(w).links[0]] })],
  ['a set for a bid another row owns', 1, 'check: outcome', (w: World) => ({ ...pinFile(w), target: { ...pinFile(w).target, bid: OWNED_BID } })],
  ['a row already linked to another beer', 1, 'check: beer.untappd_id', (w: World) => ({
    ...pinFile(w), id: `2026-12-05-pin-${w.linked}`, beer: { id: w.linked, brewery: 'Somebody Else', name: 'Another Beer', abv: 5 }, links: [],
  })],
  // A NULL ABV round-trips: SQLite's json_object writes null, JSON.parse reads null, and null === null.
  ['a row without ABV and a file with abv null', 0, 'check: ok', (w: World) => ({
    ...pinFile(w), id: `2026-12-05-pin-${w.noAbv}`, beer: { id: w.noAbv, brewery: 'Pinta', name: 'Shop Beer', abv: null }, links: [],
  })],
  ['a row without ABV and a file with an ABV', 1, 'check: beer.abv', (w: World) => ({
    ...pinFile(w), id: `2026-12-05-pin-${w.noAbv}`, beer: { id: w.noAbv, brewery: 'Pinta', name: 'Shop Beer', abv: 5 }, links: [],
  })],
] as const)('the check script on %s exits %i with %s', (_name, code, line, file) => {
  const w = checkWorld();
  const decision = file(w);
  const script = path.join(w.dir, 'check-decision.cjs');
  const decisionPath = path.join(w.dir, `${decision.id}.json`);
  writeFileSync(script, checkScript);
  writeFileSync(decisionPath, JSON.stringify(decision));
  const out = spawnSync('node', [script, path.join(w.dir, 'snapshot.db'), decisionPath, '203'], { cwd: root, encoding: 'utf8' });
  expect([out.status, out.stdout, out.stderr]).toEqual([code, `${line}\n`, '']);
});

// The file-building SQL of section 10а, step 2, as written, on a row without ABV: the file it builds
// carries `"abv": null`, and the check script (like the service: `===`) accepts it.
const BUILD_OPEN = 'sqlite3 -readonly /tmp/wbb-agent/snapshot.db "SELECT json_object(\'kind\', \'pin\'';
const buildSql = instruction.slice(
  instruction.indexOf(BUILD_OPEN) + 'sqlite3 -readonly /tmp/wbb-agent/snapshot.db "'.length,
  instruction.indexOf('" > /tmp/wbb-agent/pin-<beer_id>.json'),
);

test('the file-building SQL writes a NULL ABV that the check script accepts', () => {
  const w = checkWorld();
  const db = openDb(path.join(w.dir, 'snapshot.db'));
  const sql = buildSql.replace('<дата>', '2026-12-06').replace('<N>', '830').replace('<bid>', String(CHECK_BID))
    .replace('<outcome>', "json_object('kind', 'set')").replace('<beer_id>', String(w.noAbv));
  const row = db.prepare(sql).pluck().get() as string;
  db.close();
  const built = { ...JSON.parse(row), target: { bid: CHECK_BID, brewery: 'Pinta', name: 'Shop Beer' } };
  const decisionPath = path.join(w.dir, `2026-12-06-pin-${w.noAbv}.json`);
  const script = path.join(w.dir, 'check-decision.cjs');
  writeFileSync(script, checkScript);
  writeFileSync(decisionPath, JSON.stringify(built));
  const out = spawnSync('node', [script, path.join(w.dir, 'snapshot.db'), decisionPath, '830'], { cwd: root, encoding: 'utf8' });
  expect([built.beer.abv, out.status, out.stdout, out.stderr]).toEqual([null, 0, 'check: ok\n', '']);
});

// The links subquery sits inside `json(...)`: without it SQLite would embed the array as a JSON string.
test('the file-building SQL writes the tap links as a JSON array the decision parser accepts', () => {
  const w = checkWorld();
  const db = openDb(path.join(w.dir, 'snapshot.db'));
  upsertMatch(db, '', 'TEST DRIVE BLANK', w.orphan, 0.9);
  const sql = buildSql.replace('<дата>', '2026-12-06').replace('<N>', '203').replace('<bid>', String(CHECK_BID))
    .replace('<outcome>', "json_object('kind', 'set')").replace('<beer_id>', String(w.orphan));
  const row = db.prepare(sql).pluck().get() as string;
  db.close();
  const built = { ...JSON.parse(row), target: { bid: CHECK_BID, brewery: 'Brokreacja', name: 'Test Drive' } };
  expect(built.links).toEqual([
    { ontapRef: 'TEST DRIVE', breweryRef: CHECK_BREWERY },
    { ontapRef: 'TEST DRIVE BLANK', breweryRef: '' },
    { ontapRef: 'TEST DRIVE ORANGE', breweryRef: CHECK_BREWERY },
  ]);
  expect(parseDecisionFile(built, `2026-12-06-pin-${w.orphan}`).links).toEqual(built.links);
});

// Amendment 3, change 2: the owner asks for a pin by a line of its own. One pattern, defined in the
// Terms and used by the jq filter that reads the issue's comments.
const pinRequestPattern = /\*\*рядок прохання про пін\*\*[\s\S]*?`(\^\(пін[^`]+)`/.exec(instruction)![1];

test('the pin-request pattern of the Terms is the one the brief fixed', () => {
  expect(pinRequestPattern).toBe('^(пін|pin)\\s+([0-9]+)\\s*(→|->)\\s*([0-9]+)\\s*$');
});

test('the jq filter matches request lines with the pattern of the Terms, case-insensitively', () => {
  expect(instruction).toContain(`match("${pinRequestPattern.replace(/\\/g, '\\\\')}"; "i")`);
});

test.each([
  ['пін 52137 → 2029598', '52137', '2029598'],
  ['pin 52137 -> 2029598', '52137', '2029598'],
  ['Пін 1 →2', '1', '2'],
])('the pin-request pattern accepts %s', (line, beerId, bid) => {
  const m = new RegExp(pinRequestPattern, 'i').exec(line);
  expect([m?.[2], m?.[4]]).toEqual([beerId, bid]);
});

test.each(['пін 52137 2029598', 'зроби пін 52137 → 2029598', 'пін abc → 1'])('the pin-request pattern rejects %s', (line) => {
  expect(new RegExp(pinRequestPattern, 'i').test(line)).toBe(false);
});

test('the pin-request answer header appears exactly once as a template line', () => {
  expect(instruction.match(/^\*\*triage-fixer: відповідь на прохання про пін\*\*$/gm)).toHaveLength(1);
});

test('the request filter reads only comments newer than the latest answer, by the owner filter', () => {
  expect(instruction).toContain('startswith("**triage-fixer: відповідь на прохання про пін**"))) | (.body | capture("Опрацьовано до коментаря: (?<id>[0-9]+)") | .id | tonumber)] | max // 0) as $answered');
  expect(instruction).toContain('select(.author_association == "OWNER" and .performed_via_github_app == null and .id > $answered)');
  expect(instruction).toContain('Опрацьовано до коментаря: <найбільший `id` серед рядків `/tmp/wbb-agent/pin-asks-<N>.jsonl`>');
});

// The complete filter of section 10а, step 9, as written, run by jq on a comments array.
const askFilter = (() => {
  const open = "jq -c --arg login \"$AGENT_LOGIN\" --arg app \"$AGENT_APP\" '";
  const from = instruction.indexOf(open) + open.length;
  return instruction.slice(from, instruction.indexOf("' /tmp/wbb-agent/comments-<N>.json", from));
})();

const ownerComment = (id: number, body: string) => ({
  id, html_url: `https://github.com/x/y/issues/830#issuecomment-${id}`, created_at: `2026-12-06T10:0${id - 100}:00Z`,
  user: { login: 'ysilvestrov' }, author_association: 'OWNER', performed_via_github_app: null, body,
});
const agentComment = (id: number, body: string) => ({
  ...ownerComment(id, body), performed_via_github_app: { slug: 'claude' },
});

function runAskFilter(comments: unknown[]): unknown[] {
  const dir = makeTempDirectory('wbb-pin-asks-');
  const file = path.join(dir, 'comments.json');
  writeFileSync(file, JSON.stringify(comments));
  const out = spawnSync('jq', ['-c', '--arg', 'login', 'ysilvestrov', '--arg', 'app', 'claude', askFilter, file], { encoding: 'utf8' });
  expect([out.status, out.stderr]).toEqual([0, '']);
  return out.stdout.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
}

const askNoise = [
  agentComment(104, 'пін 9 → 99'),
  { ...ownerComment(105, 'пін 8 → 88'), author_association: 'NONE' },
  ownerComment(106, 'будь ласка, пін 7 → 77'),
];
const ask = (id: number, pins: { beerId: number; bid: number }[]) => ({
  id, html_url: `https://github.com/x/y/issues/830#issuecomment-${id}`, created_at: `2026-12-06T10:0${id - 100}:00Z`, pins,
});

test('the pin-request filter returns only the owner comments after the answered one, with their parsed pairs', () => {
  const reply = agentComment(103, '**triage-fixer: відповідь на прохання про пін**\n\nОпрацьовано до коментаря: 101');
  const comments = [ownerComment(101, 'пін 1 → 11'), ownerComment(102, 'text\nPin 2 -> 22\r\nпін 3 → 33'), reply, ...askNoise];
  expect(runAskFilter(comments)).toEqual([ask(102, [{ beerId: 2, bid: 22 }, { beerId: 3, bid: 33 }])]);
});

test('without an answer the pin-request filter returns every owner request, in order', () => {
  const comments = [ownerComment(101, 'пін 1 → 11'), ownerComment(102, 'пін 2 → 22'), ...askNoise];
  expect(runAskFilter(comments)).toEqual([ask(101, [{ beerId: 1, bid: 11 }]), ask(102, [{ beerId: 2, bid: 22 }])]);
});

test.each([
  'Це прохання, і прохання — не згода',
  'ти не перевіряєш — чи це те саме пиво, не оцінюєш',
  'рядок без ABV дозволено (файл несе `"abv": null`',
  'на його явне прохання пропонуєш знову',
  '`не запропоновано: більше п\'яти рішень у PR — попроси окремо`',
  'Пару попросив власник у коментарі <html_url>; чи це те саме пиво, агент не оцінював.',
  'Пункт діє й на issue з `agent:needs-human` і з власними зупинками',
  'Пункт 1б — одиниця роботи й PR з рішеннями цього прогону (розділ 2)',
  'Пишеш її завжди, коли дійшов до цього кроку: без неї наступний прогін узяв би ті самі прохання знову.',
])('the instruction states the pin-request rule: %s', (sentence) => {
  expect(flat).toContain(sentence);
});

// The membership query of section 10а, step 9, as written: one answer line for every case.
const MEMBER_OPEN = 'sqlite3 -readonly /tmp/wbb-agent/snapshot.db "SELECT CASE WHEN b.id IS NULL THEN \'missing\'';
const memberSql = instruction.slice(
  instruction.indexOf(MEMBER_OPEN) + 'sqlite3 -readonly /tmp/wbb-agent/snapshot.db "'.length,
  instruction.indexOf('LEFT JOIN enrich_failures ef ON ef.beer_id = q.id"') + 'LEFT JOIN enrich_failures ef ON ef.beer_id = q.id'.length,
);

test('the membership query tells a row of the issue from a missing, foreign, retired and linked one', () => {
  const w = checkWorld();
  const db = openDb(path.join(w.dir, 'snapshot.db'));
  const fail = (beerId: number) => db.prepare(
    `INSERT INTO enrich_failures (beer_id, brewery, name, search_url, source_url, outcome, candidates_count, candidates_summary, fail_count, last_at)
     SELECT id, brewery, name, '', '', 'not_found', 1, '', 1, '2026-12-01T00:00:00Z' FROM beers WHERE id = ?`,
  ).run(beerId);
  [w.orphan, w.noAbv, w.owner, w.linked].forEach(fail);
  db.prepare('UPDATE enrich_failures SET issue_number = 830 WHERE beer_id IN (?, ?, ?)').run(w.orphan, w.noAbv, w.linked);
  db.prepare("UPDATE enrich_failures SET issue_number = 830, retired_at = '2026-12-02T00:00:00Z' WHERE beer_id = ?").run(w.noAbv);
  db.prepare('UPDATE enrich_failures SET issue_number = 999 WHERE beer_id = ?').run(w.owner);
  const ask = (beerId: number) => db.prepare(memberSql.replace('<N>', '830').replace('<beer_id>', String(beerId))).pluck().get();
  const answers = [ask(w.orphan), ask(w.owner), ask(w.noAbv), ask(w.linked), ask(999_999)];
  db.close();
  expect(answers).toEqual(['ok', 'other_issue 999', 'retired', 'linked 777', 'missing']);
});

test('the membership query calls a row without an enrich_failures row, or with a NULL issue number, other_issue none', () => {
  const w = checkWorld();
  const db = openDb(path.join(w.dir, 'snapshot.db'));
  db.prepare(
    `INSERT INTO enrich_failures (beer_id, brewery, name, search_url, source_url, outcome, candidates_count, candidates_summary, fail_count, last_at)
     SELECT id, brewery, name, '', '', 'not_found', 1, '', 1, '2026-12-01T00:00:00Z' FROM beers WHERE id = ?`,
  ).run(w.orphan);
  const ask = (beerId: number) => db.prepare(memberSql.replace('<N>', '830').replace('<beer_id>', String(beerId))).pluck().get();
  const answers = [ask(w.noAbv), ask(w.orphan)];
  db.close();
  expect(answers).toEqual(['other_issue none', 'other_issue none']);
});

// Amendment 3, change 1: a no-fix outcome records its verdicts itself; the human is asked only for
// decisions. `npm run adjudicate` and `--apply` survive only in the list of CLAUDE.md rules that do
// not apply in the cloud.
const cloudExceptions = instruction.slice(instruction.indexOf('У хмарі не діють такі пункти `CLAUDE.md`'), instruction.indexOf('**Результат прогону над новим issue'));

test('npm run adjudicate and --apply appear only in the list of rules that do not apply in the cloud', () => {
  expect([instruction.match(/npm run adjudicate/g)?.length, instruction.match(/--apply/g)?.length]).toEqual([1, 1]);
  expect(cloudExceptions).toContain('(`npm run adjudicate -- --apply`)');
});

test('no request to the human names a command', () => {
  const asks = instruction.split('\n').filter((line) => line.includes('Що потрібно від людини'));
  expect(asks.filter((line) => /npm run|--apply|sudo|adjudicate/.test(line))).toEqual([]);
});

// A request block runs from a line starting «Що потрібно від людини» to the template's next field line, `PR:`.
const requestBlocks = (() => {
  const lines = instruction.split('\n');
  return lines.flatMap((line, i) => (line.startsWith('Що потрібно від людини') ? [lines.slice(i, i + lines.slice(i).findIndex((l) => l.startsWith('PR:')))] : []));
})();

test('the guard sees every request block of the stop templates, and one of them spans several lines', () => {
  expect(requestBlocks.map((block) => block.length)).toEqual([1, 1, 1, 4, 1]);
});

test('no request block, in whole, names a host command', () => {
  expect(requestBlocks.filter((block) => /npm run|--apply|sudo|adjudicate|systemctl|\/opt\//.test(block.join('\n')))).toEqual([]);
});

test.each(['| жоден `unrescued` рядок не є дефектом (усі', '| жоден `unrescued` рядок не є дефектом, і є рядки для піна', '| `counts.rescued` = `counts.probed`, `counts.inconclusive` 0, `counts.unreached` 0'])(
  'the stop row starting %s does not hand verdicts to the human',
  (start) => {
    const rows = instruction.split('\n').filter((line) => line.trimStart().startsWith(start));
    expect(rows).toHaveLength(1);
    expect([/[Вв]ердикти без фіксу \(крок 10\)/.test(rows[0]), rows[0].includes('adjudicate')]).toEqual([true, false]);
  },
);

test.each([
  'Вердикти без фіксу застосовуєш лише тоді, коли сервіс виконує той самий код, яким зроблено пробу: `deployed --same-code <M>` дає код 0 (`M` — коміт проби, крок 6), і `codeRevision` кожної відповіді `adjudicate` дорівнює `R` — `revision` з цієї відповіді.',
  '`npm run -s data-agent -- deployed --same-code <M>` і файлом `deployed-main.json`, далі `jq -r \'.revision\' /tmp/wbb-agent/deployed-main.json` — це `R`.',
  '«вердикти не застосовано: сервіс виконує інший код, ніж проба (`deployed --same-code` — код <rc>, `revision` <revision або —>, шляхи: <shipping або —>)»',
  '`codeRevision` сторінки ≠ `R` — її `verdictId` не застосовуєш («не застосовано: сервіс передеплоєно під час проби»)',
  '`codeRevision` ≠ `R` — рядок «вердикти не застосовано: сервіс передеплоєно під час проби (`revision` <R>, `codeRevision` <codeRevision>)».',
  '`apply` з кодом 0: `verdictId` той самий, `issue` = `<N>` і `codeRevision` = `R`',
  'Вердикти (без фіксу): `deployed --same-code <M>` — код 0, `revision` <R>.',
  'вимір, а не вирок: маркер `unrescued` рядка не запечатує',
  'Рядки `inconclusive` не дістають нічого.',
  'Що не застосовано в цьому прогоні, не застосовує ніхто, і повтору немає',
  'Порядок обов\'язковий: вердикти → **новий** зліпок → файли рішень.',
  'Проба (розділ 4, крок 6) дала `counts.rescued` > 0 — виконай розділ 4, крок 10',
])('the instruction states the no-fix verdict rule: %s', (sentence) => {
  expect(flat).toContain(sentence);
});

test('no-fix verdicts no longer demand that the service runs the probe commit itself', () => {
  expect([flat.includes('if .revision == $m then "same"'), flat.includes('сервіс не на `main` цього прогону'), flat.includes('`deployed --contains <M>`')])
    .toEqual([false, false, false]);
});

// The path pattern of a decision PR is the service's own id pattern, wrapped as a path: a file the
// agent may put in such a PR is exactly a file `decide` can be asked to execute.
test('the decision-PR path pattern is the decision id pattern of the code', () => {
  expect(decisionPathPattern).toBe(`^decisions/${DECISION_ID_RE.source.slice(1, -1)}\\.json$`);
});

test('a child issue is reconciled by its parent\'s decision PR, never by the label-without-PR row', () => {
  expect(instruction).toContain('**Дочірнє issue в очікуванні** (Терміни) звіряє лише рядок 0, замість рядків 1–5');
  expect(instruction).toContain(".[] | select(.status != \"removed\") | .filename' | grep -E '^decisions/[0-9]{4}-[0-9]{2}-[0-9]{2}-remap-<P>-<C>\\.json$'");
});

// Section 10б, step 3, as written: the remap file the SQL builds on a snapshot passes the service's
// schema and the agent's check (the service's own reading of each row), with a marker and without one.
const REMAP_OPEN = 'sqlite3 -readonly /tmp/wbb-agent/snapshot.db "SELECT json_object(\'kind\', \'remap\'';
const remapSql = instruction.slice(
  instruction.indexOf(REMAP_OPEN) + 'sqlite3 -readonly /tmp/wbb-agent/snapshot.db "'.length,
  instruction.indexOf('" > /tmp/wbb-agent/decision-new/<дата>-remap-<N>-<C>.json'),
);
const coverageSql = /"(WITH latest AS \([^"]+ef\.beer_id IN \(<ids>\)[^"]*)"/.exec(instruction)![1];

function remapWorld() {
  const dir = makeTempDirectory('wbb-remap-sql-');
  const snapshot = path.join(dir, 'snapshot.db');
  const db = openDb(snapshot);
  migrate(db);
  const seed = (brewery: string, name: string, issue: number, marker: { issue: number; at: string } | null, sourceUrl: string, lastAt: string) => {
    const id = seedBeer(db, {
      untappd_id: null, name, brewery, style: null, abv: 7, rating_global: null,
      normalized_name: name.toLowerCase(), normalized_brewery: brewery.toLowerCase(),
    });
    recordEnrichFailure(db, {
      beer_id: id, brewery, name, search_url: '', source_url: sourceUrl, outcome: 'not_found',
      candidates_count: 3, candidates_summary: '', at: lastAt,
    });
    db.prepare('UPDATE enrich_failures SET issue_number = ?, review_class = ?, unrescued_issue = ?, unrescued_at = ? WHERE beer_id = ?')
      .run(issue, 'matcher_bug', marker?.issue ?? null, marker?.at ?? null, id);
    return id;
  };
  const marked = seed('Old Nation', 'B-43', 511, { issue: 334, at: '2026-10-08T07:13:21.796Z' }, '', '2026-10-01T00:00:00.000Z');
  const plain = seed('Moczybroda Brewery', 'LSD', 511, null, '', '2026-10-01T00:00:00.000Z');
  // A shop row the enrichment touched an hour ago: the weak coverage signal of docs/issue-severity.md.
  const fresh = seed('Pinta', 'Shop Beer', 511, null, 'https://shop.example/b', new Date(Date.now() - 3_600_000).toISOString());
  return { dir, snapshot, db, marked, plain, fresh };
}

test('the remap file the instruction\'s SQL builds passes the schema and the agent\'s check, marker kept as an object', async () => {
  const w = remapWorld();
  const sql = remapSql.replace('<дата>', '2026-12-09').replaceAll('<N>', '511').replaceAll('<C>', '1061')
    .replace('<ids>', `${w.plain}, ${w.marked}`);
  const built = JSON.parse(w.db.prepare(sql).pluck().get() as string);
  w.db.close();
  const file = path.join(w.dir, '2026-12-09-remap-511-1061.json');
  writeFileSync(file, JSON.stringify(built));
  expect({
    built,
    parsed: parseDecisionFile(built, '2026-12-09-remap-511-1061'),
    check: await checkRemap({ snapshot: w.snapshot, file, issue: null }),
  }).toEqual({
    built: {
      kind: 'remap', id: '2026-12-09-remap-511-1061', from: 511, to: 1061,
      rows: [
        { beerId: w.marked, brewery: 'Old Nation', name: 'B-43', unrescued: { issue: 334, at: '2026-10-08T07:13:21.796Z' } },
        { beerId: w.plain, brewery: 'Moczybroda Brewery', name: 'LSD', unrescued: null },
      ],
    },
    parsed: built,
    check: 'check: ok',
  });
});

test('the remap SQL leaves out a row that is no longer on the issue', () => {
  const w = remapWorld();
  w.db.prepare('UPDATE enrich_failures SET issue_number = 999 WHERE beer_id = ?').run(w.plain);
  const sql = remapSql.replace('<дата>', '2026-12-09').replaceAll('<N>', '511').replaceAll('<C>', '1061')
    .replace('<ids>', `${w.plain}, ${w.marked}`);
  const built = JSON.parse(w.db.prepare(sql).pluck().get() as string);
  w.db.close();
  expect(built.rows.map((r: { beerId: number }) => r.beerId)).toEqual([w.marked]);
});

test.each([
  ['old rows with no taps and no fresh shop touch', (w: ReturnType<typeof remapWorld>) => `${w.marked}, ${w.plain}`, 0],
  ['a shop row touched within 14 days', (w: ReturnType<typeof remapWorld>) => `${w.marked}, ${w.fresh}`, 1],
])('the coverage SQL of a child issue counts %s as %i', (_name, ids, count) => {
  const w = remapWorld();
  const value = w.db.prepare(coverageSql.replace('<ids>', ids(w))).pluck().get();
  w.db.close();
  expect(value).toBe(count);
});

test('the coverage SQL does not take another brewery\'s beer of the same name for this one', () => {
  const w = remapWorld();
  const pub = upsertPub(w.db, { slug: 'p', name: 'P', address: null, city: 'warszawa', lat: null, lon: null });
  insertTaps(w.db, createSnapshot(w.db, pub, new Date().toISOString()), [
    { tap_number: 1, beer_ref: 'LSD', brewery_ref: 'Another Brewery', abv: null, ibu: null, style: null, u_rating: null },
  ]);
  upsertMatch(w.db, 'Moczybroda Brewery', 'LSD', w.plain, 1);
  upsertMatch(w.db, 'Another Brewery', 'LSD', w.marked, 1);
  const count = (id: number) => w.db.prepare(coverageSql.replace('<ids>', String(id))).pluck().get();
  const counts = [count(w.plain), count(w.marked)];
  w.db.close();
  expect(counts).toEqual([0, 1]);
});

test('deferred rows are measured again before the stop that takes the issue out of work', () => {
  const step = instruction.slice(instruction.indexOf('«Куди» = «відкласти» — зупинка'));
  expect(step.slice(0, step.indexOf('   - `rows` непорожній, а умова'))).toContain(
    'виконай для кожного рядка «відкласти» обидва запити кроку 2\n     розділу 10б на зліпку цього прогону.');
});

test('the coverage SQL leaves out retired and linked rows', () => {
  const w = remapWorld();
  const sql = coverageSql.replace('<ids>', String(w.fresh));
  const count = () => w.db.prepare(sql).pluck().get();
  const waiting = count();
  w.db.prepare('UPDATE beers SET untappd_id = 9 WHERE id = ?').run(w.fresh);
  const linked = count();
  w.db.prepare('UPDATE beers SET untappd_id = NULL WHERE id = ?').run(w.fresh);
  w.db.prepare("UPDATE enrich_failures SET retired_at = '2026-12-01T00:00:00.000Z' WHERE beer_id = ?").run(w.fresh);
  const retired = count();
  w.db.close();
  expect([waiting, linked, retired]).toEqual([1, 0, 0]);
});

test('the child issue template puts the agent\'s first line first and the scope block last', () => {
  const template = /\*\*Дочірнє issue\*\* \(тіло[\s\S]*?````markdown\n([\s\S]*?)\n````/.exec(instruction)![1];
  expect(template.split('\n')[0]).toBe('triage-fixer: створено з #<P>');
  expect(template.trimEnd().endsWith('```triage-scope\n<вивід jq кроку 2>\n```')).toBe(true);
});

test.each(['дочірнє issue закрито', 'рядки перенесено'])('the template header «%s» appears exactly once as a template line', (header) => {
  expect(instruction.match(new RegExp(`^\\*\\*triage-fixer: ${header}\\*\\*$`, 'gm'))).toHaveLength(1);
});

// Section 10а, step 8, as written: the jq that turns each file of a PR closed without a merge into a
// `Відхилено:` line gives the pin shape for a pin and the remap shape section 10б, step 1 reads.
const rejectJq = /base64 -d \| jq -c '(if \.kind == "remap"[^']+)'/.exec(instruction)![1];

test.each([
  ['a pin file', { kind: 'pin', id: '2026-12-05-pin-37895', beer: { id: 37895, brewery: 'Brokreacja Brewery', name: 'TEST DRIVE', abv: 0.5 }, links: [], target: { bid: 5039134, brewery: 'Brokreacja', name: 'Test Drive' }, outcome: { kind: 'set' } },
    '{"beerId":37895,"brewery":"Brokreacja Brewery","name":"TEST DRIVE","bid":5039134}'],
  ['a remap file', { kind: 'remap', id: '2026-12-09-remap-511-1061', from: 511, to: 1061, rows: [{ beerId: 37586, brewery: 'Old Nation', name: 'B-43', unrescued: null }, { beerId: 30036, brewery: 'M', name: 'LSD', unrescued: null }] },
    '{"remap":[511,1061],"beerIds":[37586,30036]}'],
])('the rejection jq of a closed decision PR turns %s into its line', (_name, file, line) => {
  const out = spawnSync('jq', ['-c', rejectJq], { input: JSON.stringify(file), encoding: 'utf8' });
  expect([out.status, out.stdout]).toEqual([0, `${line}\n`]);
});

// Section 10б, step 1: a rejection line of the remap shape keeps back a group that shares a row with it,
// from the same issue only; a pin rejection line never does.
const rejectedRemapJq = /--argjson n <N> '(\[\$r\[\] \| select\(\.remap\?[^']+)'/.exec(instruction)![1];

test.each([
  ['a group sharing a row with a rejected remap from this issue', [37586, 40], 511, 1],
  ['a group with no row of it', [1, 2], 511, 0],
  ['the same rows from another issue', [37586], 999, 0],
] as const)('the rejected-remap filter counts %s as %i', (_name, ids, n, count) => {
  const dir = makeTempDirectory('wbb-rejected-remap-');
  const rejected = path.join(dir, 'rejected.jsonl');
  writeFileSync(rejected, '{"beerId":37586,"brewery":"Old Nation","name":"B-43","bid":5}\n{"remap":[511,1061],"beerIds":[37586,30036]}\n');
  const out = spawnSync('jq', ['-n', '--slurpfile', 'r', rejected, '--argjson', 'ids', JSON.stringify(ids), '--argjson', 'n', String(n), rejectedRemapJq], { encoding: 'utf8' });
  expect([out.status, out.stdout]).toEqual([0, `${count}\n`]);
});

// The project rules carry the remap the agent now proposes, in both agent files (CLAUDE.md, AGENTS.md).
test('the project rules say the agent proposes a remap by a decision, not only by a comment', () => {
  const claude = readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
  const agents = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  expect([
    claude.includes('рядків не перемаплює, а лише пропонує розподіл коментарем'),
    claude.includes('`decisions/<дата>-remap-<звідки>-<куди>.json`'),
    agents.includes('`decisions/<date>-remap-<from>-<to>.json`'),
  ]).toEqual([false, true, true]);
});

// The Terms' child-issue filter, as written: it prints the parent only for an agent record whose body
// starts with exactly the child line; anything an owner or another session could write prints nothing.
const childJq = /\| jq -r --arg login "\$AGENT_LOGIN" --arg app "\$AGENT_APP" '(select\(\.pull_request == null[^']+)'/.exec(instruction)![1];

test.each([
  ['the agent\'s child issue', {}, '511\n'],
  ['a CRLF first line', { body: 'triage-fixer: створено з #511\r\nМеханізм' }, '511\n'],
  ['an issue the owner wrote by hand', { performed_via_github_app: null }, ''],
  ['another account', { user: { login: 'someone' } }, ''],
  ['a pull request', { pull_request: { url: 'x' } }, ''],
  ['a body that quotes the line after other text', { body: 'див. triage-fixer: створено з #511' }, ''],
  ['a child of a weekly pack, from rows without an issue', { body: 'triage-fixer: створено з #0\n\nМеханізм' }, '0\n'],
  ['a parent number with a leading zero', { body: 'triage-fixer: створено з #0511' }, ''],
  ['no body', { body: null }, ''],
])('the child-issue filter on %s prints %j', (_name, change, out) => {
  const issue = {
    user: { login: 'ysilvestrov' }, author_association: 'OWNER', performed_via_github_app: { slug: 'claude' },
    body: 'triage-fixer: створено з #511\n\nМеханізм: …', ...change,
  };
  const r = spawnSync('jq', ['-r', '--arg', 'login', 'ysilvestrov', '--arg', 'app', 'claude', childJq], { input: JSON.stringify(issue), encoding: 'utf8' });
  expect([r.status, r.stdout]).toEqual([0, out]);
});

test('the reconciliation of a child issue in waiting has exactly the rows 0а–0є, each once', () => {
  const rows = instruction.split('\n').filter((line) => /^\| 0[а-яєі] \| /.test(line)).map((line) => line.split('|')[1].trim());
  expect(rows).toEqual(['0а', '0б', '0в', '0г', '0д', '0е', '0є']);
});

test('closing an issue is allowed only in sections 11, 10а step 7, 4 step 7, for an empty issue and for an empty child issue in waiting', () => {
  expect(flat).toContain('не закриваєш issue інакше, ніж за розділом 11 (`closeout` з `ready: true` і непорожнім `rows`), за розділом 10а, крок 7 (`closeout` з `ready: true` після рішень, за його умовами), за розділом 4, крок 7 (`closeout` з `ready: true` і непорожнім `rows` після вердиктів без фіксу, лише для issue пункту 4), за розділом 11, «Закрити порожнє issue» (`closeout` з `ready: true` і `rows: []`, за його умовами) і, останнє, порожнє дочірнє issue в очікуванні (Терміни) за розділом 10б, «Закрити порожнє дочірнє issue»;');
});

// #1078: an issue closed without the agent's own fix keeps the closing header the reopen rule reads,
// and a reopened one is stopped on entry, since the label reconciliation may not read its comments.
test('a closing without an own fix keeps the closing header, and a reopened issue stops in section 4', () => {
  expect([
    flat.includes('**Коментар закриття, варіант «без власного фіксу»** (в issue; розділ 10а, крок 7, і розділ 4, крок 7; за розділом 11, «Закрити порожнє issue», — цей самий варіант, зокрема й після власного фіксу): той самий заголовок `**triage-fixer: закриття**`'),
    flat.includes('**Перед кроком 1 — чи не закривав ти це issue.**'),
    flat.includes('- `reopened` — зупинка «issue відкрито знову після закриття агентом» (з `agent:needs-human`) і більше нічого'),
    flat.includes('- `reported` — про це вже доповідав: нічого не пишеш і міток не ставиш; issue не береш і переходиш до наступного кандидата пункту 4'),
    flat.includes('пункт 3 теж проходить ці кроки, але з `agent:in-progress` і, можливо, гілкою фіксу — для нього завжди зупинка'),
  ]).toEqual([true, true, true, true, true]);
});

// #1078: the reopen check before section 4 step 1 counts only the agent's own records, and tells a
// reopen already reported from a new one, so an owner who removed agent:needs-human gets no second stop.
const reopenJq = /jq -rs --arg login "\$AGENT_LOGIN" --arg app "\$AGENT_APP" '(add \/\/ \[\] \| [^']+)'/.exec(instruction)![1];
const own = { user: { login: 'ysilvestrov' }, author_association: 'OWNER', performed_via_github_app: { slug: 'claude' } };
const closing = { ...own, body: '**triage-fixer: закриття**\n\nЧим вирішено: рішеннями PR #1062' };
const reopenStop = { ...own, body: '**triage-fixer: зупинка**\r\n\nЧому зупинка: issue відкрито знову після закриття агентом.' };

test.each([
  ['no comments', [[]], 'none\n'],
  ['an own closing comment', [[closing]], 'reopened\n'],
  ['an own closing comment on the second page', [[], [closing]], 'reopened\n'],
  ['a closing and the reopen stop already written', [[closing], [reopenStop]], 'reported\n'],
  ['the owner quoting the closing header by hand', [[{ ...closing, performed_via_github_app: null }]], 'none\n'],
  ['another account with the header', [[{ ...closing, user: { login: 'someone' } }]], 'none\n'],
  ['a header quoted after other text', [[{ ...own, body: 'див. **triage-fixer: закриття**' }]], 'none\n'],
  ['the reopen stop with no closing comment', [[reopenStop]], 'none\n'],
])('the reopen check on %s prints its state', (_name, pages, out) => {
  const r = spawnSync('jq', ['-rs', '--arg', 'login', 'ysilvestrov', '--arg', 'app', 'claude', reopenJq], { input: pages.map((p) => JSON.stringify(p)).join('\n'), encoding: 'utf8' });
  expect([r.status, r.stdout]).toEqual([0, out]);
});

// spec 2026-12-12-agent-daily-metrics: every run marks its start once, and that mark never stops it.
const RUN_START = '. /tmp/wbb-agent/env.sh && cd /home/user/wbb-main && npm run -s data-agent -- run-start --agent claude > /tmp/wbb-agent/run-start.json 2> /tmp/wbb-agent/run-start.err; echo "exit $?"';

test('the run mark is called exactly once, as claude, from the main tree', () => {
  expect(instruction.split(RUN_START).length - 1).toBe(1);
  expect(instruction.match(/data-agent -- run-start/g)).toEqual(['data-agent -- run-start']);
});

test('the run mark comes after step 4 (npm ci) and before the choice of work', () => {
  const step4 = instruction.indexOf('4. **Дерево `main`**');
  const mark = instruction.indexOf(RUN_START);
  const choice = instruction.indexOf('## 3. Вибір роботи');
  expect([step4 < mark, mark < choice]).toEqual([true, true]);
});

test('the production writes are three, run-start among them; the old count is gone', () => {
  expect(instruction).not.toContain('рівно дві речі');
  expect(instruction).toContain('у прод пишеш рівно три речі');
  expect(instruction).toContain('і `run-start --agent claude` — один рядок обліку прогону, лише кроком 4а');
});

test('neither the stop rule nor the refusal table applies to the run mark', () => {
  expect(instruction).toContain('немає в таблиці розділу 12 (крім кроку 4а розділу 2: його код не зупиняє ніколи)');
  expect(instruction).toContain('`run-start`\n(розділ 2, крок 4а) цій таблиці не підкоряється зовсім: будь-який його код — прогін триває.');
});

test('AGY marks its run via MCP tool run_start in step 4a without stopping on failure', () => {
  const step4a = instruction.indexOf('4а. **Відмітка прогону**');
  const step5 = instruction.indexOf('5. **GitHub — лише `gh api`');
  const section4a = instruction.slice(step4a, step5);
  expect(section4a).toContain('**AGY:** виклич MCP-інструмент `run_start`');
  expect(section4a).toContain('Будь-який код — і 0, і\n   ненульовий — прогін триває');
  expect(instruction).toContain('(для AGY — MCP-інструмент `run_start`)');
});

test('AGY run_start reminder appears at the very top before section 1', () => {
  const reminder = instruction.indexOf('**Для сесії AGY (через MCP `wbb-agent`):**');
  const section1 = instruction.indexOf('## 1. Хто ти і чого не робиш');
  expect(reminder).toBeGreaterThan(-1);
  expect(reminder).toBeLessThan(section1);
  expect(instruction.slice(reminder, section1)).toContain('run_start');
});

// spec 2026-12-26-per-row-unlock: one rule closes an issue with no rows left; every place that finds one refers to it.
test('the empty-issue rule is written once, with its five conditions', () => {
  const heading = '### Закрити порожнє issue\n';
  expect(instruction.split(heading)).toHaveLength(2);
  const body = instruction.split(heading)[1].split('\n## ')[0];
  expect([...body.matchAll(/^- \((.)\) /gm)].map((m) => m[1])).toEqual(['а', 'б', 'в', 'г', 'ґ']);
});

test.each([
  ['the label reconciliation', 'зняти `agent:needs-human`, далі — розділ 11, «Закрити порожнє issue» |'],
  ['section 4 step 2', '`ready: true` і `rows: []` — розділ 11, «Закрити порожнє issue»; непорожній `rows`'],
  ['section 4 step 7', 'рядки тим часом злінкувались: розділ 11, «Закрити порожнє issue».'],
  ['section 10а step 7', '- `ready: true` і `rows: []` — розділ 11, «Закрити порожнє issue». Цей PR там незавершеним не рахується.'],
  ['section 11 step 4', '- `ready: true` і `rows: []` — «Закрити порожнє issue» (нижче).'],
])('%s hands an issue with no rows to the one rule', (_where, sentence) => {
  expect(flat).toContain(sentence);
});

test('the instruction no longer stops on an issue with no rows, nor promises a retry on closing', () => {
  expect([
    flat.includes('Зупинка «closeout без рядків»'),
    flat.includes('усі рядки закриті рішеннями'),
    flat.includes('для декомпозиції — ніколи'),
    flat.includes('Вердиктів у декомпозиції не застосовуєш'),
    flat.includes('обнулення бекофу, коли issue закриють'),
    flat.includes('`agent:needs-human` агент не знімає ніколи'),
  ]).toEqual([false, false, false, false, false, false]);
});

// The two rows that lift the label come before the row that leaves the issue alone: the first match acts.
test('the rows that lift agent:needs-human stand before the row that leaves the issue alone', () => {
  const rows = instruction.split('\n').filter((line) => line.startsWith('| `agent:needs-human` | ')).map((line) => line.split('|')[3].trim());
  expect(rows.slice(0, 3).map((action) => action.split(/[.,]|: /)[0])).toEqual([
    'мердж і є рішенням власника', 'зняти `agent:needs-human`', 'issue не брати й не чіпати',
  ]);
});

const lastStopJq = /jq -rcs --arg login "\$AGENT_LOGIN" --arg app "\$AGENT_APP" '(add \/\/ \[\] \| [^']+)'/.exec(instruction)![1];
const note = (created_at: string, body: string, change = {}) => ({ ...own, created_at, body, ...change });
const STOP = '**triage-fixer: зупинка**\n\n';
const agy = { user: { login: 'wbb-triage-fixer[bot]' }, author_association: 'NONE', performed_via_github_app: { slug: 'wbb-triage-fixer' } };

test.each([
  ['no comments', [[]], '"none"'],
  ['a stop that names a PR', [[note('2026-12-15T14:30:30Z', `${STOP}Чому зупинка: ліміт раундів рев'ю.\nPR: #1130\nГілка: x`)]],
    '{"createdAt":"2026-12-15T14:30:30Z","pr":1130,"empty":false}'],
  ['an empty-closeout stop with backticks', [[note('2026-12-13T06:05:07Z', `${STOP}Чому зупинка: \`closeout\` без рядків.\r\nPR: #1076\r\n`)]],
    '{"createdAt":"2026-12-13T06:05:07Z","pr":1076,"empty":true}'],
  ['a no-rows stop without a PR', [[note('2026-12-14T07:03:49Z', `${STOP}Чому зупинка: issue без живих рядків.\nPR: немає`)]],
    '{"createdAt":"2026-12-14T07:03:49Z","pr":null,"empty":true}'],
  ['the newest of two stops, across pages', [[note('2026-12-02T00:00:00Z', `${STOP}PR: #2`)], [note('2026-12-01T00:00:00Z', `${STOP}PR: #1`)]],
    '{"createdAt":"2026-12-02T00:00:00Z","pr":2,"empty":false}'],
  ['a decomposition after the stop', [[note('2026-12-01T00:00:00Z', `${STOP}PR: #1`), note('2026-12-02T00:00:00Z', '**triage-fixer: запропонований розподіл**')]], '"none"'],
  ['a closing after the stop', [[note('2026-12-01T00:00:00Z', `${STOP}PR: #1`), note('2026-12-02T00:00:00Z', '**triage-fixer: закриття**')]], '"none"'],
  ['a stop of the other agent', [[note('2026-12-01T00:00:00Z', `${STOP}PR: #1`, agy)]], '"none"'],
  ['the login and the app marker without the owner association', [[note('2026-12-01T00:00:00Z', `${STOP}PR: #1`, { author_association: 'NONE' })]], '"none"'],
  ['the owner quoting a stop by hand', [[note('2026-12-01T00:00:00Z', `${STOP}PR: #1`, { performed_via_github_app: null })]], '"none"'],
  ['a PR number only inside a sentence', [[note('2026-12-01T00:00:00Z', `${STOP}Що зроблено: див. PR: #7`)]], '{"createdAt":"2026-12-01T00:00:00Z","pr":null,"empty":false}'],
])('the last-stop filter on %s', (_name, pages, out) => {
  const r = spawnSync('jq', ['-rcs', '--arg', 'login', 'ysilvestrov', '--arg', 'app', 'claude', lastStopJq], { input: pages.map((p) => JSON.stringify(p)).join('\n'), encoding: 'utf8' });
  expect([r.status, r.stdout.trim()]).toEqual([0, out.replace(/^"none"$/, 'none')]);
});

// The stops this rule was written for were left by AGY, whose records carry no OWNER association.
test('the last-stop filter reads the stops of an AGY session (#1088, #953) and not those of Claude', () => {
  const read = (pages: unknown[][]) => spawnSync('jq', ['-rcs', '--arg', 'login', 'wbb-triage-fixer[bot]', '--arg', 'app', 'wbb-triage-fixer', lastStopJq], { input: pages.map((p) => JSON.stringify(p)).join('\n'), encoding: 'utf8' }).stdout.trim();
  expect([
    read([[note('2026-12-15T14:30:30Z', `${STOP}PR: #1130`, agy)]]),
    read([[note('2026-12-13T06:05:07Z', `${STOP}Чому зупинка: \`closeout\` без рядків.\nPR: #1076`, agy)]]),
    read([[note('2026-12-15T14:30:30Z', `${STOP}PR: #1130`)]]),
  ]).toEqual([
    '{"createdAt":"2026-12-15T14:30:30Z","pr":1130,"empty":false}',
    '{"createdAt":"2026-12-13T06:05:07Z","pr":1076,"empty":true}',
    'none',
  ]);
});

// The remap file checks the marker that `apply` changes, so a snapshot read before `apply` is not good enough.
const snapshotWaitJq = /jq -e --arg t "\$T" '([^']+)' \/tmp\/wbb-agent\/snapshot\.json/.exec(instruction)![1];

test.each([
  ['read before the last apply', { builtAt: '2026-12-26T10:00:00.000Z' }, 1],
  ['read in the same second, which proves nothing', { builtAt: '2026-12-26T10:05:00.500Z' }, 1],
  ['read a second later', { builtAt: '2026-12-26T10:05:01.000Z' }, 0],
  ['without builtAt', {}, 1],
])('a snapshot %s ends the wait with code %j', (_name, report, code) => {
  const r = spawnSync('jq', ['-e', '--arg', 't', '2026-12-26T10:05:00Z', snapshotWaitJq], { input: JSON.stringify(report), encoding: 'utf8' });
  expect(r.status).toBe(code);
});

// Spec 2026-12-26-agent-work-policy-design.md: split work first, no issue for one dead row, an older
// model for specs, the document line.
test('the fix reviewer and the spec reviewer are two rows of the limits table', () => {
  expect([secondCell('модель рецензента фіксу').startsWith('інша модель Claude, ніж твоя. Для сесії Opus — `sonnet`'), secondCell('модель рецензента спеки')])
    .toEqual([true, 'старша за твою: для `sonnet` — `opus`, для `opus` — `fable`; для `fable` — `opus` (старшої немає)']);
});

test.each([
  'усередині — дочірнє issue перед рештою; далі `effort/S`, `effort/M`, `effort/L`, без мітки effort — останнім; далі менший номер issue',
  'дає рівно один рядок, а обидва запити розділу 10б, крок 2, — охоплення й застарілих знімків — для нього `0`, пропускаєш мовчки',
  '| охоплення більше 0 або рядків ≥ 2 | дочірнє issue й перемап (далі цей крок) |',
  '| один рядок, охоплення 0, запит застарілих знімків більше 0 | так само: чи пиво зникло, невідомо |',
  '| один рядок, охоплення 0, запит застарілих знімків 0 | issue **не** заводиш: «Куди» = «відкласти»',
  'Немає в коментарі чи хоч щось інше — діагноз про інший вхід, зупинки немає',
  'вхід <beerId>: <16 символів відбитка>',
  'Цей прогін ще не брав зліпка — візьми його зараз (розділ 4, крок 1); файл попереднього прогону не годиться',
  'Рядок «Документ» обов\'язковий у **кожному** PR, який додає чи міняє файл у `docs/superpowers/specs/`',
  'Документ: [<шлях>](https://github.com/ysilvestrov/warsaw-beer-bot/blob/<гілка>/<шлях>)',
  'рядок «Документ» (нижче) на кожну спеку',
  'Старша модель недоступна: <перший рядок помилки або назва моделі>',
])('the work policy says: %s', (sentence) => {
  expect(flat).toContain(sentence);
});

const issueListJq = /issues\?state=open&labels=orphan-triage&per_page=100" \\\n {2}\| jq '([^']+)'/.exec(instruction)![1];

test('the issue list gives the author, the app and the first line of the body, and drops pull requests', () => {
  const page = [
    { number: 1128, labels: [{ name: 'Severity-4' }], assignees: [], user: { login: 'ysilvestrov' }, author_association: 'OWNER', performed_via_github_app: { slug: 'claude' }, body: 'triage-fixer: створено з #370\r\nдалі' },
    { number: 1129, labels: [], assignees: [], user: { login: 'x' }, author_association: 'NONE', performed_via_github_app: null, body: null },
    { number: 1130, labels: [], assignees: [], user: { login: 'x' }, author_association: 'NONE', body: '', pull_request: {} },
  ];
  const r = spawnSync('jq', ['-c', issueListJq], { input: JSON.stringify(page), encoding: 'utf8' });
  expect(r.stdout.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
    { number: 1128, labels: ['Severity-4'], assignees: [], author: 'ysilvestrov', association: 'OWNER', app: 'claude', first: 'triage-fixer: створено з #370' },
    { number: 1129, labels: [], assignees: [], author: 'x', association: 'NONE', app: null, first: '' },
  ]);
});

test('the stale-tap query counts pubs whose last snapshot, older than three days, still has the beer', () => {
  const staleSql = /"(WITH stale AS [^"]+<id>)"/.exec(instruction)![1];
  const db = openDb(':memory:');
  migrate(db);
  const beer = (name: string) => {
    const id = seedBeer(db, { untappd_id: null, name, brewery: 'B', style: null, abv: 5, rating_global: null, normalized_name: name, normalized_brewery: 'b' });
    upsertMatch(db, 'B', name, id, 1);
    return id;
  };
  const [silent, fresh, gone] = [beer('silent'), beer('fresh'), beer('gone')];
  const snapshot = (pub: string, ageDays: number, taps: string[]) => insertTaps(
    db,
    createSnapshot(db, upsertPub(db, { slug: pub, name: pub, address: null, lat: null, lon: null, city: 'warszawa' }), new Date(Date.now() - ageDays * 86_400_000).toISOString()),
    taps.map((beer_ref, i) => ({ tap_number: i + 1, beer_ref, brewery_ref: 'B', abv: null, ibu: null, style: null, u_rating: null })),
  );
  snapshot('quiet', 9, ['gone']);
  snapshot('quiet', 5, ['silent']);
  snapshot('live', 1, ['fresh']);
  const ask = (id: number) => db.prepare(staleSql.replace('<id>', String(id))).pluck().get();
  const answers = [ask(silent), ask(fresh), ask(gone)];
  db.close();
  expect(answers).toEqual([1, 0, 0]);
});

test('the input print changes with the brewery, the name and the strength, also between A/B and A B', () => {
  const sql = /"(SELECT json_array\(ef\.brewery[^"]+<beerId>)"/.exec(instruction)![1];
  const db = openDb(':memory:');
  migrate(db);
  const add = (brewery: string, name: string, abv: number | null) => {
    const id = seedBeer(db, { untappd_id: null, name, brewery, style: null, abv, rating_global: null, normalized_name: name, normalized_brewery: brewery });
    db.prepare(`INSERT INTO enrich_failures (beer_id, brewery, name, search_url, source_url, outcome, candidates_count, candidates_summary, fail_count, last_at)
      VALUES (?, ?, ?, '', '', 'not_found', 0, '', 1, '2026-12-01T00:00:00Z')`).run(id, brewery, name);
    return db.prepare(sql.replace('<beerId>', String(id))).pluck().get();
  };
  const inputs = [add('B', 'A/B', 5), add('B', 'A B', 5), add('B', 'A|B', null), add('C', 'A/B', 5.5)];
  db.close();
  expect(inputs).toEqual(['["B","A/B",5.0]', '["B","A B",5.0]', '["B","A|B",null]', '["C","A/B",5.5]']);
});

test('the project rules carry the document line and the exception for the cloud reviewer', () => {
  const rules = readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
  expect([
    rules.includes('`Документ: [<шлях>](https://github.com/ysilvestrov/warsaw-beer-bot/blob/<гілка>/<шлях>)`'),
    rules.includes('його спеки читає старша модель Claude (`docs/agent/triage-fixer.md`, розділ 8), доки detent не вміє'),
  ]).toEqual([true, true]);
});

// Section 10в, the weekly pack of decisions. Everything that selects rows, reads the owner's lines or
// builds a file is a query or a jq filter in the instruction; each is run here as written.
const packSection = instruction.split('\n## 10в. ')[1].split('\n## ')[0];
const jq = (args: string[], input: unknown) => {
  const r = spawnSync('jq', args, { input: JSON.stringify(input), encoding: 'utf8' });
  expect([r.status, r.stderr]).toEqual([0, '']);
  return r.stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as unknown);
};
const packBranchPattern = /`(\^claude\/decisions-[^`]+\$)` \(\*\*гілка пакета\*\*\)/.exec(instruction)![1];

test.each([
  ['claude/decisions-2026-12-28', true],
  ['agy/decisions-2026-12-28', false],
  ['claude/decisions-2026-12-28-2', false],
  ['claude/issue-964-decision', false],
])('the pack branch pattern and the daily status agree on %s: %s', (ref, isPack) => {
  expect([new RegExp(packBranchPattern).test(ref), agentBranch(ref)?.issue === null]).toEqual([isPack, isPack]);
});

test('the pack list filters by the branch pattern of the Terms, and the status reads the same first line', () => {
  expect([
    instruction.includes(`(.head.ref | test("${packBranchPattern}"))`),
    instruction.includes('--arg first "triage-fixer: тижневі рішення <дата>"'),
    agentBranch('claude/decisions-2026-12-28')!.firstLine,
  ]).toEqual([true, true, 'triage-fixer: тижневі рішення 2026-12-28']);
});

const packRecordJq = /--arg first "[^"]+" '(select\([^']+)'/.exec(instruction)![1];

test.each([
  ['the pack Claude opened', {}, [7]],
  ['a CRLF first line', { body: 'triage-fixer: тижневі рішення 2026-12-28\r\n\r\nRefs' }, [7]],
  ['another date', { body: 'triage-fixer: тижневі рішення 2026-12-21' }, []],
  ['a PR the owner opened by hand', { performed_via_github_app: null }, []],
  ['no body', { body: null }, []],
])('the pack record filter on %s', (_name, change, out) => {
  const pr = { ...own, number: 7, body: 'triage-fixer: тижневі рішення 2026-12-28\n\nRefs #831', ...change };
  expect(jq(['--arg', 'first', 'triage-fixer: тижневі рішення 2026-12-28', packRecordJq], pr)).toEqual(out);
});

test('the daily limits of the pack stand in the one table of limits', () => {
  const limits = instruction.split('\n').filter((line) => /^\| (інтервал між пакетами|рядки в одному пакеті|рядки джерела 1|раунди за коментарями в одному пакеті|виклики `decide` пакета|строк відмови)/.test(line)).map((line) => /[0-9]+/.exec(line.split('|')[2])![0]);
  expect(limits).toEqual(['7', '20', '8', '5', '8', '60']);
});

function packWorld() {
  const dir = makeTempDirectory('wbb-pack-sql-');
  const snapshot = path.join(dir, 'snapshot.db');
  const db = openDb(snapshot);
  migrate(db);
  const add = (name: string, issue: number | null, reviewClass = 'matcher_bug') => {
    const id = seedBeer(db, { untappd_id: null, name, brewery: 'B', style: null, abv: 5, rating_global: null, normalized_name: name, normalized_brewery: 'b' });
    recordEnrichFailure(db, { beer_id: id, brewery: 'B', name, search_url: '', source_url: '', outcome: 'not_found', candidates_count: 3, candidates_summary: '', at: '2026-12-01T00:00:00.000Z' });
    db.prepare('UPDATE enrich_failures SET issue_number = ?, review_class = ? WHERE beer_id = ?').run(issue, reviewClass, id);
    return id;
  };
  const pour = (pub: string, ageDays: number, names: string[]) => insertTaps(
    db,
    createSnapshot(db, upsertPub(db, { slug: pub, name: pub, address: null, lat: null, lon: null, city: 'warszawa' }), new Date(Date.now() - ageDays * 86_400_000).toISOString()),
    names.map((beer_ref, i) => ({ tap_number: i + 1, beer_ref, brewery_ref: 'B', abv: null, ibu: null, style: null, u_rating: null })),
  );
  return { dir, snapshot, db, add, pour };
}

test('the live-beer query of the pack takes only actionable unowned rows on fresh taps, more pubs first', () => {
  const sql = /"(WITH latest AS \([^"]+ORDER BY COUNT\(\*\) DESC, b\.id)"/.exec(packSection)![1];
  const w = packWorld();
  const beers: [string, number | null, string][] = [
    ['one', null, 'parser_bug'], ['two', null, 'parser_bug'], ['owned', 831, 'parser_bug'],
    ['refused', null, 'not_on_untappd'], ['silent', null, 'parser_bug'], ['gone', null, 'parser_bug'],
  ];
  const ids = beers.map(([name, issue, reviewClass]) => {
    const id = w.add(name, issue, reviewClass);
    upsertMatch(w.db, 'B', name, id, 1);
    return id;
  });
  w.add('dead', null, 'parser_bug');
  w.pour('A', 2, ['gone']);
  w.pour('A', 1, ['one', 'two', 'two', 'owned', 'refused']);
  w.pour('C', 1, ['two']);
  w.pour('Quiet', 5, ['silent']);
  const rows = (w.db.prepare(sql).pluck().all() as string[]).map((row) => JSON.parse(row));
  w.db.close();
  expect(rows).toEqual([
    { beerId: ids[1], brewery: 'B', name: 'two', abv: 5, reviewClass: 'parser_bug', pubs: 2, where: 'A, C' },
    { beerId: ids[0], brewery: 'B', name: 'one', abv: 5, reviewClass: 'parser_bug', pubs: 1, where: 'A' },
  ]);
});

// A row the deployed code already finds waits for the bot, whatever an older stop said about it. The query
// is the two readings of the proof the bot itself uses: current, and in flight after the unlock.
test.each([
  ['a current proof', '', [true, false], 1, 0],
  ['an unlocked row whose free lookup is not spent', ", unlocked_at = '2026-12-21T00:00:00Z'", [false, true], 1, 1],
  ['a proof beaten by a newer negative probe', ", unrescued_at = '2026-12-22T00:00:00Z', unrescued_issue = 831", [false, false], 0, 0],
  ['a proof for another strength', ', rescued_abv = 7', [false, false], 0, 0],
  ['a proof under another issue', ', rescued_issue = 830', [false, false], 0, 0],
])('the rescue-proof exclusion on %s', (_name, change, bot, count, rearm) => {
  const sql = /"(SELECT ef\.beer_id FROM enrich_failures ef [^"]+rescued_issue[^"]+)"/.exec(packSection)![1];
  const w = packWorld();
  const [id, plain] = [w.add('proven', 831), w.add('plain', 831)];
  w.db.exec(`UPDATE beers SET untappd_lookup_count = 0, untappd_lookup_at = NULL, rearm_count = ${rearm} WHERE id = ${id}`);
  w.db.exec(`UPDATE enrich_failures SET rescued_issue = 831, rescued_at = '2026-12-20T00:00:00Z', rescued_probed_at = '2026-12-20T00:00:00Z', rescued_bid = 5,
    rescued_brewery = 'B', rescued_name = 'proven', rescued_abv = 5, rescued_lookup_count = 0, rescued_lookup_at = NULL, rescued_rearm_count = 0${change} WHERE beer_id = ${id}`);
  const rows = w.db.prepare(sql.replace('<ids>', `${id}, ${plain}`)).pluck().all();
  const readings = [hasCurrentRescueProof(w.db, id, 831), isRescueInFlight(w.db, id, 831)];
  w.db.close();
  expect([readings, rows]).toEqual([bot, [id].slice(0, count)]);
});

const releaseSql = /"(WITH a\(id, answer\)[^"]+)" > \/tmp\/wbb-agent\/decision-new\/<дата>-release-<from>\.json/.exec(packSection)![1];
const buildRelease = (w: ReturnType<typeof packWorld>, from: number, answers: [number, string][]) => {
  const sql = releaseSql.replaceAll('<дата>', '2026-12-28').replaceAll('<from>', String(from))
    .replace("(<beer_id>, '<відповідь>'), (<beer_id>, '<відповідь>')", answers.map(([id, to]) => `(${id}, '${to}')`).join(', '));
  const built = JSON.parse(w.db.prepare(sql).pluck().get() as string);
  const file = path.join(w.dir, `2026-12-28-release-${from}.json`);
  writeFileSync(file, JSON.stringify(built));
  return { built, file };
};

test('the release file of an issue passes the schema and the agent\'s check, marker and class kept', async () => {
  const w = packWorld();
  const [marked, plain, elsewhere] = [w.add('marked', 831), w.add('plain', 831, 'parser_bug'), w.add('elsewhere', 999)];
  w.db.prepare('UPDATE enrich_failures SET unrescued_issue = 831, unrescued_at = ? WHERE beer_id = ?').run('2026-12-20T00:00:00.000Z', marked);
  const { built, file } = buildRelease(w, 831, [[plain, 'keep'], [marked, 'not_on_untappd'], [elsewhere, 'keep']]);
  w.db.close();
  expect({ built, check: await checkRemap({ snapshot: w.snapshot, file, issue: null }) }).toEqual({
    built: {
      kind: 'release', id: '2026-12-28-release-831', from: 831,
      rows: [
        { beerId: marked, brewery: 'B', name: 'marked', reviewClass: 'matcher_bug', unrescued: { issue: 831, at: '2026-12-20T00:00:00.000Z' }, to: 'not_on_untappd' },
        { beerId: plain, brewery: 'B', name: 'plain', reviewClass: 'parser_bug', unrescued: null, to: 'keep' },
      ],
    },
    check: 'check: ok',
  });
});

test('the release file of rows without an issue carries the re-arm count for a retry only', async () => {
  const w = packWorld();
  const [retry, refused] = [w.add('retry', null), w.add('refused', null)];
  w.db.prepare('UPDATE beers SET rearm_count = 2 WHERE id = ?').run(retry);
  const { built, file } = buildRelease(w, 0, [[retry, 'retry'], [refused, 'not_on_untappd']]);
  w.db.close();
  expect({ rows: built.rows, check: await checkRemap({ snapshot: w.snapshot, file, issue: null }) }).toEqual({
    rows: [
      { beerId: retry, brewery: 'B', name: 'retry', reviewClass: 'matcher_bug', unrescued: null, to: 'retry', rearmCount: 2 },
      { beerId: refused, brewery: 'B', name: 'refused', reviewClass: 'matcher_bug', unrescued: null, to: 'not_on_untappd' },
    ],
    check: 'check: ok',
  });
});

test('the remap SQL builds a file from rows without an issue', async () => {
  const w = packWorld();
  const [free, owned] = [w.add('free', null), w.add('owned', 831)];
  const sql = remapSql.replace('<дата>', '2026-12-28').replaceAll('<N>', '0').replaceAll('<C>', '1061').replace('<ids>', `${free}, ${owned}`);
  const built = JSON.parse(w.db.prepare(sql).pluck().get() as string);
  w.db.close();
  const file = path.join(w.dir, '2026-12-28-remap-0-1061.json');
  writeFileSync(file, JSON.stringify(built));
  expect({ built, check: await checkRemap({ snapshot: w.snapshot, file, issue: null }) }).toEqual({
    built: { kind: 'remap', id: '2026-12-28-remap-0-1061', from: 0, to: 1061, rows: [{ beerId: free, brewery: 'B', name: 'free', unrescued: null }] },
    check: 'check: ok',
  });
});

test.each([['0', 0, 'check: ok'], ['831', 1, 'check: issue']])('the check script on a pin without an issue, asked about %s, exits %i', (issue, code, line) => {
  const w = checkWorld();
  const { issue: _dropped, ...decision } = pinFile(w);
  const [script, file] = [path.join(w.dir, 'check-decision.cjs'), path.join(w.dir, `${decision.id}.json`)];
  writeFileSync(script, checkScript);
  writeFileSync(file, JSON.stringify(decision));
  const out = spawnSync('node', [script, path.join(w.dir, 'snapshot.db'), file, issue], { cwd: root, encoding: 'utf8' });
  expect([out.status, out.stdout, out.stderr]).toEqual([code, `${line}\n`, '']);
});

// Source 2: the last state comment of either agent decides; a stop of another kind is no source.
const packStopJq = /jq -cs '(add \/\/ \[\] \| \[\.\[\] \| select\(\(\.user\.login[^']+)'/.exec(packSection)![1];
const agyRecord = { user: { login: 'wbb-triage-fixer[bot]' }, author_association: 'NONE', performed_via_github_app: { slug: 'wbb-triage-fixer' } };
const state = (day: number, who: object, body: string) => ({ ...who, created_at: `2026-12-${day}T00:00:00Z`, html_url: `u${day}`, body });
const noDefect = '**triage-fixer: зупинка**\n\nЧому зупинка: дефекту в коді не знайдено.';

test.each([
  ['a stop without a defect', [state(10, own, noDefect)], ['u10']],
  ['the same stop of the other agent, in its own words', [state(10, agyRecord, '**triage-fixer: зупинка**\r\n\r\nдефекту в поточному коді не лишилося')], ['u10']],
  ['a distribution', [state(10, agyRecord, '**triage-fixer: запропонований розподіл**\nx')], ['u10']],
  ['a later stop of another kind', [state(10, own, noDefect), state(11, own, '**triage-fixer: зупинка**\n\nЧому зупинка: ліміт раундів')], []],
  ['a later closing', [state(10, own, noDefect), state(11, agyRecord, '**triage-fixer: закриття**')], []],
  ['a comment of the owner after it', [state(10, own, noDefect), state(11, { ...own, performed_via_github_app: null }, noDefect)], ['u10']],
  ['no comments', [], []],
])('the source of stopped rows on %s', (_name, comments, urls) => {
  expect(jq(['-cs', packStopJq], comments).map((c) => (c as { url: string }).url)).toEqual(urls);
});

// The owner's lines in the pack PR: whole lines only, the last one for a row wins.
const directivesJq = /--argjson ids '\[<id коментарів>\]' '([^']+)'/.exec(packSection)![1];

test('the directive filter reads whole lines of the named owner comments, the last word per row', () => {
  const comments = [
    ownerComment(101, 'ні 5\nПін 7 → 700\r\nлишити 9'),
    ownerComment(102, 'Лишити 5\npin 8 -> 800\nя думаю, ні 7'),
    agentComment(103, 'ні 8'),
    ownerComment(104, 'ні 9'),
  ];
  expect(jq(['-cs', '--argjson', 'ids', '[101,102,103]', directivesJq], comments)).toEqual([
    { beerId: 5, answer: 'leave', bid: null, comment: 102 },
    { beerId: 7, answer: 'pin', bid: 700, comment: 101 },
    { beerId: 8, answer: 'pin', bid: 800, comment: 102 },
    { beerId: 9, answer: 'leave', bid: null, comment: 101 },
  ]);
});

const rejectedLinesJq = /jq -c --arg login "\$AGENT_LOGIN" --arg app "\$AGENT_APP" '(\.\[\] \| [^']+)' >> \/tmp\/wbb-agent\/rejected-pack\.jsonl/.exec(packSection)![1];
const rejectedCountJq = /--arg since "[^\n]+" '(\[\$r\[\] \| select\(\.brewery[^']+)'/.exec(packSection)![1];

test.each([
  ['the same pin, however old', 'pin', 700, 1],
  ['another pin', 'pin', 701, 0],
  ['the same «ні» within 60 days', 'not_on_untappd', null, 1],
  ['a «відкласти» rejected 60 days ago', 'keep', null, 0],
  ['a row nobody set aside', 'leave', null, 0],
])('a rejected proposal keeps back %s: %s', (_name, answer, bid, count) => {
  const row = { beerId: 7, brewery: 'B', name: 'x' };
  const line = (o: object) => `Відхилено: ${JSON.stringify(o)}`;
  const comments = [
    { ...own, created_at: '2026-01-01T00:00:00Z', body: `**triage-fixer: пакет відхилено**\r\n${line({ ...row, bid: 700 })}\r\n${line({ release: 'keep', ...row })}` },
    { ...own, created_at: '2026-12-20T00:00:00Z', body: `**triage-fixer: пакет відхилено**\n${line({ release: 'not_on_untappd', ...row })}\n${line({ leave: true, ...row, name: 'other' })}` },
    { ...own, performed_via_github_app: null, created_at: '2026-12-21T00:00:00Z', body: `**triage-fixer: пакет відхилено**\n${line({ leave: true, ...row })}` },
  ];
  const dir = makeTempDirectory('wbb-rejected-pack-');
  const [rejected, cand] = [path.join(dir, 'r.jsonl'), path.join(dir, 'c.json')];
  writeFileSync(rejected, jq(['-c', '--arg', 'login', 'ysilvestrov', '--arg', 'app', 'claude', rejectedLinesJq], comments).map((r) => JSON.stringify(r)).join('\n'));
  writeFileSync(cand, JSON.stringify(row));
  expect(jq(['-n', '--slurpfile', 'r', rejected, '--slurpfile', 'c', cand, '--arg', 'answer', answer, '--argjson', 'bid', String(bid), '--arg', 'since', '2026-10-29T00:00:00Z', rejectedCountJq], '')).toEqual([count]);
});

test('a row set aside with «лишити» is out for every answer for 60 days', () => {
  const dir = makeTempDirectory('wbb-left-pack-');
  const [rejected, cand] = [path.join(dir, 'r.jsonl'), path.join(dir, 'c.json')];
  writeFileSync(rejected, JSON.stringify({ leave: true, beerId: 7, brewery: 'B', name: 'x', at: '2026-12-20T00:00:00Z' }));
  writeFileSync(cand, JSON.stringify({ beerId: 7, brewery: 'B', name: 'x' }));
  const count = (answer: string, since: string) => jq(['-n', '--slurpfile', 'r', rejected, '--slurpfile', 'c', cand, '--arg', 'answer', answer, '--argjson', 'bid', '1', '--arg', 'since', since, rejectedCountJq], '')[0];
  expect([count('pin', '2026-10-29T00:00:00Z'), count('keep', '2026-10-29T00:00:00Z'), count('pin', '2026-12-21T00:00:00Z')]).toEqual([1, 1, 0]);
});

test('a pack closed without a merge writes one rejection line per proposal', () => {
  const filter = /jq -c '(if \.kind == "remap" then \{remap[^']+release[^']+)'/.exec(packSection)![1];
  const release = { kind: 'release', id: 'x', from: 831, rows: [{ beerId: 1, brewery: 'B', name: 'x', reviewClass: 'matcher_bug', unrescued: null, to: 'keep' }, { beerId: 2, brewery: 'B', name: 'y', reviewClass: 'matcher_bug', unrescued: null, to: 'not_on_untappd' }] };
  const pin = { kind: 'pin', beer: { id: 3, brewery: 'B', name: 'z', abv: 5 }, target: { bid: 700 } };
  const remap = { kind: 'remap', from: 0, to: 1061, rows: [{ beerId: 4 }] };
  expect([release, pin, remap].flatMap((file) => jq(['-c', filter], file))).toEqual([
    { release: 'keep', beerId: 1, brewery: 'B', name: 'x' },
    { release: 'not_on_untappd', beerId: 2, brewery: 'B', name: 'y' },
    { beerId: 3, brewery: 'B', name: 'z', bid: 700 },
    { remap: [0, 1061], beerIds: [4] },
  ]);
});

test('the scan for older files of the same rows names only the files that hold one of them', () => {
  const filter = /--argjson ids '\[<beer_id>, …\]' '([^']+)'/.exec(packSection)![1];
  const scan = (file: object) => {
    const r = spawnSync('jq', ['-r', '--arg', 'f', 'decisions/x.json', '--argjson', 'ids', '[7, 8]', filter], { input: JSON.stringify(file), encoding: 'utf8' });
    return [r.status, r.stdout, r.stderr];
  };
  expect([scan({ beer: { id: 7 } }), scan({ rows: [{ beerId: 1 }, { beerId: 8 }] }), scan({ beer: { id: 9 } }), scan({ rows: [{ beerId: 1 }] })])
    .toEqual([[0, 'decisions/x.json\n', ''], [0, 'decisions/x.json\n', ''], [0, '', ''], [0, '', '']]);
});

test('an older file of the same row loses that row only: the others keep their standing consent', () => {
  const filter = /'(\.rows \|= map[^']+)'/.exec(packSection)![1];
  const file = { kind: 'release', id: '2026-12-21-release-0', from: 0, rows: [{ beerId: 7, to: 'keep' }, { beerId: 8, to: 'keep' }] };
  const r = spawnSync('jq', ['-c', '--argjson', 'ids', '[7]', filter], { input: JSON.stringify(file), encoding: 'utf8' });
  expect([r.status, JSON.parse(r.stdout)]).toEqual([0, { kind: 'release', id: '2026-12-21-release-0', from: 0, rows: [{ beerId: 8, to: 'keep' }] }]);
});

test('the files of an open decision PR name their issues and rows', () => {
  const filter = /jq -c '(\{id, issues:[^']+)'/.exec(packSection)![1];
  const files = [{ kind: 'pin', id: 'a', issue: 203, beer: { id: 1 } }, { kind: 'pin', id: 'b', beer: { id: 2 } }, { kind: 'release', id: 'c', from: 0, rows: [{ beerId: 3 }] }, { kind: 'remap', id: 'd', from: 511, to: 9, rows: [{ beerId: 4 }] }];
  expect(files.flatMap((file) => jq(['-c', filter], file))).toEqual([
    { id: 'a', issues: [203], beers: [1] }, { id: 'b', issues: [], beers: [2] }, { id: 'c', issues: [], beers: [3] }, { id: 'd', issues: [511], beers: [4] },
  ]);
});

test.each([
  'з міткою `agent:decision-review` не звіряєш зовсім, ні рядком 0, ні рядками 1–5: його резерв веде сесія агента, що його створив',
  'жодної команди з `issues/0` не запускаєш',
  'а коли пакетів ще не було — у змердженому PR спеки #1185: без нього кожен прогін витрачав би бюджет',
  'сесія AGY цього розділу не виконує, а лише зважає на пакет у «Звірці рішень»',
  'Сумнів — це «ні», ніколи не пін',
  'і жоден PR пакета, у будь-якому стані, цього issue не називає |',
  'цю відповідь запропонує тижневий пакет рішень',
  '**Незавершений пакет, який називає це issue чи рядок',
  'і тоді, коли issue веде інший агент або на ньому `agent:needs-human`: рядки з нього прибрав цей пакет',
  'обірваний прогін повторить усе спочатку',
])('the instruction states the pack rule: %s', (sentence) => {
  expect(flat).toContain(sentence.replace(/^\*\*/, ''));
});

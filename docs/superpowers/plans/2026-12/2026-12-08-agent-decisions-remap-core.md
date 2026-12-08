# План: перемап рядків як рішення за мерджем — ядро (PR 1 з 2)

> Виконання: `superpowers:executing-plans`, усе інлайн; наскрізне рев'ю ядра — окремий рецензент
> перед PR. Обв'язка (інструкція агента, `CLAUDE.md`) — окремий план після мерджу цього PR.

Спека: `docs/superpowers/specs/2026-12/2026-12-08-agent-decisions-remap-design.md` (затверджено мерджем #1057).

**Мета.** Сервіс data-agent виконує змерджений файл `decisions/<дата>-remap-<from>-<to>.json`
операцією `decide`; CI перевіряє такі файли. Агент їх поки не пише.

## Глобальні обмеження

- id: `^[0-9]{4}-[0-9]{2}-[0-9]{2}-(pin-[0-9]+|remap-[0-9]+-[0-9]+)$`.
- `rows`: 1–20, без повторів `beerId`; `from` ≠ `to`; жодних інших полів.
- Нових причин відмови й кодів клієнта немає; невідповідне «куди» — `decision_stale` з полем у журналі.
- Відповідь піна не змінюється байт у байт.
- `openWritable` отримують лише `apply` і `decide` (тест графа імпортів без змін).
- Гейт після кожної задачі: `npm test && npm run typecheck`.

## Задача 1 — схема й лінтер

Файли: `src/domain/decision-file.ts` (+ тест), `scripts/decisions/lint.ts` (+ тест), `decisions/README.md`.

- `DECISION_ID_RE` — шаблон вище. `decisionPath` без змін.
- Схема: `z.discriminatedUnion('kind', [PinFile, RemapFile])`;
  `RemapFile = strictObject({ kind: 'remap', id, from: int>0, to: int>0, rows: array(Row).min(1).max(20) })`,
  `Row = strictObject({ beerId: int>0, brewery: nonEmpty, name: nonEmpty, unrescued: strictObject({ issue: int>0, at: nonEmpty }).nullable() })`.
- Типи: `PinDecision`, `RemapDecision`, `Decision = PinDecision | RemapDecision`; `parseDecisionFile`
  повертає `Decision`. Додаткові перевірки `remap`: `id` = ім'я файла; `-remap-<from>-<to>` у `id` ті
  самі, що поля; `from` ≠ `to`; повтор `beerId` — `rows.<i>: duplicates an earlier row`. Для піна —
  як було (перевірка суфікса — лише для `kind: 'pin'`).
- Лінтер: «один файл на `beer.id`» — лише для пінів. Для перемапів: пара (рядок, `from`) не більше
  одного разу; на кожен рядок ребра `from → to` усіх файлів перемапу без циклу (DFS). Повідомлення
  «not a decision file» називає обидві форми.
- README: другий вид, приклад, правило циклу й зворотного перемапу.
- Тести (схема): валідний `remap`; `from` = `to`; id з іншими `from`/`to`; `rows` порожні; 21 рядок;
  повтор `beerId`; зайве поле на верхньому рівні, у рядку, в `unrescued`; `unrescued` без `at`; id
  `remap` з `kind: 'pin'` і навпаки. Тести (лінтер): ланцюг 511→1061, 1061→1070 проходить; два файли
  з тим самим (рядок, `from`) — помилка; цикл 511→1061 + 1061→511 — помилка; пін і перемап того самого
  рядка проходять; наявні тести пінів без змін.

## Задача 2 — читання «куди» з GitHub

Файли: `src/data-agent/github-issue.ts` (+ тест).

```ts
export type IssueRead =
  | { ok: true; state: string; isPull: boolean; labels: string[]; body: string }
  | { ok: false; reason: 'github_unavailable' | 'missing' };
export async function readIssue(n: number, deps: { fetch: GithubFetch }): Promise<IssueRead>;
```

`GET ${REPO_API}issues/<n>`; 200 → поля (`body` `null` → `''`; форма не та → `github_unavailable`);
404 чи 410 → `missing`; інший статус, відхилений fetch чи не-JSON → `github_unavailable`. Тести на
кожну гілку.

## Задача 3 — `decide` для `remap`

Файли: `src/data-agent/skills/decide-remap.ts` (новий: звірка й запис),
`src/data-agent/skills/decide-skill.ts` (розгалуження за `kind`), `src/data-agent/start.ts`
(`readIssue: (n) => readIssue(n, { fetch: githubFetch(GITHUB_TIMEOUT_MS) })`), тест
`src/data-agent/skills/decide-remap.test.ts`.

- Рядок для звірки: `SELECT ef.beer_id, ef.issue_number, ef.unrescued_at, ef.unrescued_issue,
  ef.rescued_issue, ef.review_class, ef.brewery AS ef_brewery … , ef.source_url, ef.candidates_count,
  ef.fail_count, b.brewery, b.name, b.abv, b.style FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id`.
  Для `rowSatisfiesScope` — `UntriagedFailure` з `ef`-полів (`brewery`/`name` з `ef`, як у тріажі),
  `abv`/`style` з `beers`; клас — `review_class` рядка (рядок без класу → `decision_stale`, `rows.review_class`).
- `examineRemap(db, d)` → `{ kind: 'stale', field } | { kind: 'ready', move: number[], clear: {beerId, issue}[] }`,
  поля: `rows.beer` (рядка немає), `rows.brewery`, `rows.name` (з `beers`), `rows.issue_number`,
  `rows.unrescued`, `rows.rescued`. Порядок за спекою, кроки 4–5.
- Скоуп: `checkTarget(issue, rows)` → `null` | поле `to.missing` / `to.kind` / `to.state` / `to.label` /
  `to.scope`; викликається до транзакції і, з тим самим тілом, усередині неї для рядків `move`.
- Запис: `IMMEDIATE`; `UPDATE … WHERE beer_id = ? AND issue_number = <from>` і
  `UPDATE … WHERE beer_id = ? AND issue_number = <to> AND unrescued_issue = ?`, кожен рівно 1 зміна.
- Відповідь: `{ decisionId, kind: 'remap', result, from, to, moved, cleared, pullRequest, mergeCommit, codeRevision }`.
- `StaleField` розширюється полями вище.
- Тести (справжня БД з міграцій, як `decide-skill.test.ts`): `applied` (маркер знято, `review_class`
  той самий, `moved` точний); `already_applied` без виклику `readIssue`; змішаний стан; рядок деінде;
  інша броварня; інший маркер; `rescued_issue` = `from`; «куди» 404 / PR / закрите / без мітки / без
  скоупу / рядок суперечить скоупу → `decision_stale` без запису; `github_unavailable`; чужий маркер
  на `to` → `cleared`; маркер `to` на `to` → `already_applied`, маркер лишився; рядок змінив
  `candidates_count` під час `readIssue` так, що `where` хибне → відкат без запису; рядок перейшов
  на інше issue під час `readIssue` → відкат; БД замінено → `db_not_writable`.

## Задача 4 — клієнт і документи

`scripts/data-agent-client/cli.ts` (USAGE: обидві форми id; правило id), тест клієнта;
`docs/data-agent.md` §5.2 (`decide` для `remap`, відповідь), §5.3 (рядок 25), §5.4 (кінцеві відповіді),
§5.5 (`remap` тепер є); `spec.md` (абзац «Рішення за мерджем»).

## Для плану обв'язки (з наскрізного рев'ю ядра)

- Порядок імен файлів — не порядок ланцюга: `2026-12-09-remap-1061-1070` сортується перед
  `2026-12-09-remap-511-1061`. Два кроки ланцюга одного рядка в одному PR дали б кінцевий
  `decision_stale` першому виконаному. Інструкція агента забороняє два кроки ланцюга одного рядка в
  одному PR (лінтер це дозволяє).

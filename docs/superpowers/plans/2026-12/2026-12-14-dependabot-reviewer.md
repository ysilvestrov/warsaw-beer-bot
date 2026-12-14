# Агент-рев'юер PR від Dependabot — план реалізації

> **Для агентів-виконавців:** ОБОВ'ЯЗКОВИЙ ПІД-СКІЛ: superpowers:subagent-driven-development. Кроки —
> чекбокси (`- [ ]`).

**Мета:** хмарна рутина пише коментар-рев'ю в кожен PR від Dependabot і для мажорних оновлень root npm
пробує виправлення в окремому PR `claude/deps-<n>`; мердж лишається за людиною.

**Архітектура:** рішення, які мають бути детермінованими (маркер стану, «чи переглядати знову», чи
рахується прогін гейту спробою, звірка власних PR, придатність до виправлення), живуть у чистих
функціях `scripts/deps-reviewer/core.ts` і доступні агентові через CLI `npm run -s deps-reviewer`.
Усе, що потребує судження (чейнджлог, чи зачіпає ламка зміна наш код, саме виправлення), — в інструкції
`docs/agent/deps-reviewer.md`. Тест інструкції звіряє її з константами коду, як
`scripts/agent-instruction.test.ts` робить для triage-fixer.

**Стек:** TypeScript (tsx), Vitest, `gh api` у хмарній сесії, `scripts/cloud-agent/gate.sh`.

**Спека:** `docs/superpowers/specs/2026-12/2026-12-14-dependabot-reviewer-design.md` (затверджено мерджем
#1115).

Один PR, 4 задачі. Розрізу «ядро/обв'язка» немає: задачі 2–3 стоять на функціях задачі 1, які пишуться
першими в тій самій гілці, і план не довший за чотири задачі. Задача 4 — інлайн (повний текст тут, один
файл, нових рішень немає). Виконання: subagent-driven для задач 1–3, задача 4 інлайн і входить у пакет
наскрізного рев'ю.

## Глобальні обмеження

- Агент не мерджить, не вмикає автомерж, не закриває чужих PR, не пушить у `dependabot/*`, не видаляє
  гілок, не чіпає `@ysilvestrov/detent` (спека §1.1, «Межі»).
- Виправлення — лише root npm; `extension/`, `docker`, `github-actions` — тільки коментар (спека §1.1 п. 5).
- Одна спроба на номер PR Dependabot; спробою рахується лише прогін, де гейт дійшов до тестів чи впав на
  коді; збій інфраструктури — не спроба (спека §1.1 п. 5).
- Один коментар агента на PR, редагується через `PATCH`. Маркер:
  `<!-- deps-reviewer {"head":"<sha>","checks":{…},"attempt":"…"} -->` (спека §1.1 п. 1, 6).
- Запис агента = `performed_via_github_app.slug` = `claude` (як у triage-fixer); без нього коментар
  з маркером — не стан агента.
- `.github/**`, `dependabot-qualify.yml`, вердикти qualify — не змінюються (спека §1.2).
- Тести — за п. 5 блоку detent у `CLAUDE.md`: точні асерти, без умов у тестах, межі й порожні входи.
- Запуск тестів: `npm test -- <файл>`; гейт: `npm test && npm run typecheck`.

## Фокус рев'ю

1. Перевірка ще біжить (`conclusion: null`) — PR **не** пропускається як оброблений, а маркер пише
   `pending`; наступний прогін бачить, що висновок змінився, і переписує коментар. → тест у задачі 1.
2. Коментар з маркером, але без `performed_via_github_app.slug = claude` (власник процитував) — не стан
   агента. → тест у задачі 2.
3. `npm ci` падає з `ERESOLVE` (конфлікт peer-залежностей від мажора) — це код, а не інфраструктура:
   спроба рахується. → тест у задачі 1.
4. Версії `0.x`: `0.117.1 → 0.120.0` — ламкий стрибок за semver-caret, класифікується як `major`. →
   тест у задачі 1.
5. Невідома форма гілки Dependabot (не `dependabot/npm_and_yarn/…`) — не придатна до виправлення,
   лише коментар. → тест у задачі 1.

---

### Задача 1: чисті функції стану агента

**Файли:**
- Створити: `scripts/deps-reviewer/core.ts`
- Тест: `scripts/deps-reviewer/core.test.ts`

**Інтерфейси (Produces):**

```ts
export const MARKER_PREFIX = '<!-- deps-reviewer ';
export const FIX_BRANCH_RE = /^claude\/deps-([1-9][0-9]*)$/;
export type Attempt = 'none' | 'pr' | 'failed';
export type Marker = { head: string; checks: Record<string, string>; attempt: Attempt };
export type Ecosystem = 'root-npm' | 'extension-npm' | 'docker' | 'github-actions' | 'unknown';
export type BumpKind = 'major' | 'minor' | 'patch' | 'unknown';
export type GateOutcome = 'pass' | 'code' | 'infra';
export type Reconcile = 'keep' | 'close-superseded' | 'close-merged';

export function renderMarker(m: Marker): string;            // MARKER_PREFIX + JSON + ' -->'
export function parseMarker(body: string): Marker | null;   // перший маркер у тілі; битий JSON/поля → null
export function checksState(runs: { name: string; conclusion: string | null }[]): Record<string, string>;
                                                             // conclusion null → 'pending'; дублі імен — останній
export function needsReview(prev: Marker | null, head: string, checks: Record<string, string>): boolean;
export function ecosystemOf(headRef: string): Ecosystem;
export function bumpKind(from: string, to: string): BumpKind;
export function gateOutcome(gateStdout: string): GateOutcome;
export function fixEligible(a: { ecosystem: Ecosystem; kinds: BumpKind[]; ciFailed: boolean;
  breakingHitsOurCode: boolean; attempt: Attempt }): boolean;
export function fixBranch(pr: number): string;
export function parseFixBranch(ref: string): number | null;
export function reconcile(source: { state: 'open' | 'closed'; merged: boolean }): Reconcile;
```

Значення, які пінить спека й рішення плану:
- `ecosystemOf`: `^dependabot/npm_and_yarn/extension/` → `extension-npm`; інший `^dependabot/npm_and_yarn/`
  → `root-npm`; `^dependabot/docker/` → `docker`; `^dependabot/github_actions/` → `github-actions`;
  решта → `unknown`.
- `bumpKind`: розбір `X.Y.Z` (префікс `v` і суфікс `-pre`/`+build` відкидаються). Мажор, якщо змінився X;
  при `X = 0` — якщо змінився Y; при `0.0.Z` — якщо змінився Z. Нерозбірне → `unknown`.
- `gateOutcome` дивиться на **останній непорожній рядок** stdout `gate.sh`: `GATE: PASS` → `pass`;
  `GATE: FAIL test|typecheck|build` → `code`; `GATE: FAIL preflight` або рядка `GATE:` немає → `infra`;
  `GATE: FAIL ci` → `infra`, якщо stdout містить `ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED`
  або `npm error code E5\d\d`, інакше `code` (зокрема `ERESOLVE`).
- `fixEligible` = `ecosystem === 'root-npm'` і `kinds` містить `major` і (`ciFailed` або
  `breakingHitsOurCode`) і `attempt === 'none'`.
- `needsReview`: `true`, якщо `prev === null`, або `prev.head !== head`, або множини ключів чи значення
  `checks` відрізняються; інакше `false`.
- `reconcile`: `open` → `keep`; `closed` і `merged` → `close-merged`; `closed` без мерджу →
  `close-superseded`.

- [ ] **Крок 1: тести, що падають.** `scripts/deps-reviewer/core.test.ts`, по `test` на факт:
  - `renderMarker`/`parseMarker` — круговий шлях: `parseMarker('x\n' + renderMarker(m) + '\ny')` дорівнює
    `m` для `m = { head: 'abc1234', checks: { ci: 'success', review: 'pending' }, attempt: 'none' }`;
    `parseMarker('без маркера')` → `null`; `parseMarker(MARKER_PREFIX + '{"head":1} -->')` → `null`;
    `parseMarker(MARKER_PREFIX + '{"head":"a","checks":{},"attempt":"maybe"} -->')` → `null`.
  - `checksState([{name:'ci',conclusion:null},{name:'image',conclusion:'success'}])` →
    `{ ci: 'pending', image: 'success' }`; `checksState([])` → `{}`.
  - `needsReview`: `null` → `true`; той самий head і checks → `false`; інший head → `true`;
    `{ci:'pending'}` → `{ci:'success'}` на тому ж head → `true` (Фокус 1); нова перевірка з'явилася →
    `true`.
  - `ecosystemOf` — по рядку на кожну гілку з п. «значення» плюс `'claude/deps-1'` → `unknown` (Фокус 5);
    реальні форми з історії: `dependabot/npm_and_yarn/root-prod-05e1ef5649` → `root-npm`,
    `dependabot/npm_and_yarn/extension/extension-dev-…` → `extension-npm`.
  - `bumpKind`: `('3.0.11','4.6.0')` → `major`; `('0.117.1','0.120.0')` → `major` (Фокус 4);
    `('0.0.3','0.0.4')` → `major`; `('8.3.2','8.3.5')` → `patch`; `('18.1.3','18.2.0')` → `minor`;
    `('v2','v4')` → `unknown` (не `X.Y.Z`); `('v1.2.3','v1.2.4')` → `patch`; `('2.1.0','3.5.0-rc.1')` →
    `major`.
  - `gateOutcome`: `'…\nGATE: PASS\n'` → `pass`; `GATE: FAIL test` → `code`; `GATE: FAIL preflight` →
    `infra`; `''` → `infra`; `'npm error code ERESOLVE\n…\nGATE: FAIL ci'` → `code` (Фокус 3);
    `'npm error code ENOTFOUND\nGATE: FAIL ci'` → `infra`; `'npm error code E503\nGATE: FAIL ci'` → `infra`;
    `'GATE: PASS\nщось після'` → `infra` (останній рядок не `GATE:`).
  - `fixEligible`: базовий придатний випадок `true`; по одному `false` на кожну умову (екосистема
    `extension-npm`, без `major`, ні `ciFailed` ні `breakingHitsOurCode`, `attempt: 'failed'`,
    `attempt: 'pr'`).
  - `fixBranch(1111)` → `'claude/deps-1111'`; `parseFixBranch('claude/deps-1111')` → `1111`;
    `parseFixBranch('claude/deps-0')`, `'claude/deps-12a'`, `'claude/issue-5-x'` → `null`.
  - `reconcile` — три стани.
- [ ] **Крок 2:** `npm test -- scripts/deps-reviewer/core.test.ts` — FAIL (модуля немає).
- [ ] **Крок 3:** реалізувати `core.ts` за інтерфейсами й значеннями вище.
- [ ] **Крок 4:** `npm test -- scripts/deps-reviewer/core.test.ts` — PASS; `npm run typecheck` — чисто.
- [ ] **Крок 5:** коміт `feat(deps-reviewer): pure state functions for the Dependabot reviewer agent`.

### Задача 2: CLI `deps-reviewer`

**Файли:**
- Створити: `scripts/deps-reviewer/cli.ts`
- Змінити: `package.json` — скрипт `"deps-reviewer": "tsx scripts/deps-reviewer/cli.ts"`
- Тест: `scripts/deps-reviewer/cli.test.ts`

**Інтерфейси:**
- Consumes: усе з задачі 1.
- Produces: підкоманди, кожна читає JSON-файли, які агент зберіг з `gh api` (сам CLI мережі не
  торкається), друкує **рівно один рядок JSON** у stdout, код виходу 0; 2 — неправильні аргументи чи
  нерозбірний вхід (повідомлення в stderr).

| Підкоманда | Вхід | Вивід |
|---|---|---|
| `state --pr-json <f> --comments-json <f> --checks-json <f>` | `gh api repos/…/pulls/<n>`, `…/issues/<n>/comments`, `…/commits/<sha>/check-runs` | `{"action":"review"\|"skip","commentId":<id>\|null,"head":"<sha>","ecosystem":…,"checks":{…},"attempt":…}` |
| `marker --head <sha> --checks-json <f> --attempt <a>` | check-runs | `{"marker":"<!-- deps-reviewer … -->"}` |
| `bump --from <v> --to <v>` | — | `{"kind":…}` |
| `eligible --ecosystem <e> --kinds <k,k> --ci-failed <bool> --breaking <bool> --attempt <a>` | — | `{"eligible":true\|false}` |
| `gate-outcome --log <f>` | stdout `gate.sh` | `{"outcome":…}` |
| `reconcile --agent-prs-json <f> --source-json-dir <dir>` | `gh api …/pulls?state=open` (усі відкриті PR), тека з `<n>.json` = `gh api …/pulls/<n>` | `{"actions":[{"pr":<агентський>,"source":<n>,"action":…}]}` лише для голів `FIX_BRANCH_RE` |

Правила `state`: стан агента — коментар з `performed_via_github_app.slug === 'claude'`, тіло з
`MARKER_PREFIX`; якщо таких кілька — останній за `created_at`. Без нього `commentId: null`,
`attempt: 'none'`, `action: 'review'`. `action` = `needsReview(...)`. `attempt` — з маркера.

- [ ] **Крок 1: тести, що падають** (`spawnSync` `npx tsx scripts/deps-reviewer/cli.ts …` з фікстурами в
  тимчасовій теці, як `scripts/data-agent-client/cli.test.ts`):
  - `state`: коментар агента з маркером (head = голова PR, ті самі checks) → `action: 'skip'`,
    `commentId` = його id.
  - `state`: той самий коментар, але без `performed_via_github_app` → `action: 'review'`,
    `commentId: null` (Фокус 2).
  - `state`: два коментарі агента — береться пізніший (`commentId` = пізнішого).
  - `state`: check-run `conclusion: null` → `checks.<name> = 'pending'`.
  - `reconcile`: відкриті PR `claude/deps-1111` (джерело закрите без мерджу), `claude/deps-1112`
    (джерело змерджене), `claude/deps-1113` (відкрите), `claude/issue-5-foo` (ігнорується) →
    рівно три дії `close-superseded`, `close-merged`, `keep` у порядку вхідного списку.
  - помилки: невідома підкоманда → код 2; `--attempt maybe` → код 2; нерозбірний JSON → код 2.
  - `npm-scripts`: `package.json` має `deps-reviewer` = `tsx scripts/deps-reviewer/cli.ts`.
- [ ] **Крок 2:** `npm test -- scripts/deps-reviewer/cli.test.ts` — FAIL.
- [ ] **Крок 3:** реалізувати `cli.ts` (розбір аргументів — як у `scripts/data-agent-client/cli.ts`).
- [ ] **Крок 4:** `npm test -- scripts/deps-reviewer/cli.test.ts` — PASS; `npm run typecheck` — чисто.
- [ ] **Крок 5:** коміт `feat(deps-reviewer): CLI over the reviewer's state functions`.

### Задача 3: інструкція агента і її тест

**Файли:**
- Створити: `docs/agent/deps-reviewer.md`
- Тест: `scripts/deps-reviewer/instruction.test.ts`

**Інтерфейси:**
- Consumes: CLI задачі 2, `MARKER_PREFIX`, `FIX_BRANCH_RE` з задачі 1, `scripts/cloud-agent/gate.sh`.

Зміст інструкції (українською, стиль і терміни — як `docs/agent/triage-fixer.md`; копіювати звідти
розділ про оточення сесії `/tmp/wbb-agent/env.sh` без `DATA_AGENT_URL`, визначення «запис агента» й
спосіб створення PR через `gh api … pulls --input`):

0. **Налаштування (робить людина, раз).** Середовище `wbb-deps`: мережа Limited з типовим allowlist,
   setup script — `scripts/cloud-agent/setup.sh`, **без** network secret. Рутина: промпт «виконай
   `docs/agent/deps-reviewer.md`», розклад пн і ср 10:00 UTC.
1. **Звірка власних PR** — `deps-reviewer reconcile`; для `close-superseded`/`close-merged` — коментар
   з причиною (і номером заміни, якщо знайдено відкритий PR Dependabot з тим самим пакетом) і
   `PATCH state=closed` **лише** PR агента.
2. **Для кожного відкритого PR Dependabot** (автор `dependabot[bot]`, голова в цьому репо):
   `deps-reviewer state` → `skip` — далі; `review` — п. 3–6.
3. **Що змінилося**: пакети й версії з тіла PR чи diff `package.json`; `deps-reviewer bump` на кожен;
   чейнджлог у порядку: тіло PR → `gh api repos/<o>/<r>/releases` → `CHANGELOG.md` репо пакета →
   «чейнджлог не знайдено» (ніколи не вигадувати); ламкі зміни звірити `grep`-ом з нашим кодом.
4. **CI** з SHA; перевірки, що ще біжать, так і назвати.
5. **Чого CI не доводить** — три випадки спеки §1.1 п. 4 (workflow лише на `push` у main для
   оновлень `github-actions`; мажор Node чи базового образу; prod-залежність: мердж = деплой).
6. **Виправлення**, якщо `deps-reviewer eligible` → `true`: гілка `claude/deps-<n>` від голови PR
   Dependabot, мінімальна правка, `bash scripts/cloud-agent/gate.sh > gate.log`,
   `deps-reviewer gate-outcome --log gate.log`: `pass` → пуш і PR (тіло: перший рядок
   `deps-reviewer: виправлення для #<n>`, механізм поломки, вивід гейту), `attempt: 'pr'`; `code` →
   гілку не пушити, у коментарі — що ламається з хвостом `gate.log`, `attempt: 'failed'`; `infra` →
   у коментарі «спроба не відбулася: <причина>», `attempt: 'none'`.
7. **Коментар**: вердикт одним рядком (готово до мерджу / є питання / потрібне виправлення → #PR /
   виправити не вдалося), таблиця пакетів (пакет, було → стало, вид, prod/dev, чейнджлог), CI з SHA,
   «чого CI не доводить», дубль/заміна — лише згадка; останній рядок — `deps-reviewer marker`.
   Є `commentId` — `PATCH`, немає — `POST`.
8. **Межі** — список із «Глобальних обмежень» дослівно.

- [ ] **Крок 1: тести, що падають** (`instruction.test.ts`):
  - кожна підкоманда, яку інструкція викликає як `npm run -s deps-reviewer -- <cmd>`, є в CLI
    (список підкоманд експортувати з `cli.ts` як `SUBCOMMANDS` і порівняти множини точно — і зайвих
    в інструкції, і непокритих);
  - інструкція містить `MARKER_PREFIX` дослівно і регулярку гілки, рівну `FIX_BRANCH_RE.source`;
  - рядок розкладу `пн і ср 10:00 UTC` присутній рівно раз;
  - розділ «Межі» містить кожну з шести заборон (`не мерджиш`, `не вмикаєш автомерж`,
    `не закриваєш чужих PR`, `не пушиш у \`dependabot/*\``, `не видаляєш гілок`,
    `не чіпаєш \`@ysilvestrov/detent\``);
  - інструкція не згадує `DATA_AGENT` (середовище без секрету data-agent).
- [ ] **Крок 2:** `npm test -- scripts/deps-reviewer/instruction.test.ts` — FAIL.
- [ ] **Крок 3:** написати `docs/agent/deps-reviewer.md`; додати `export const SUBCOMMANDS` у `cli.ts`.
- [ ] **Крок 4:** тест — PASS; `npm test && npm run typecheck` — зелено.
- [ ] **Крок 5:** коміт `docs(agent): deps-reviewer instruction for the cloud routine`.

### Задача 4 (інлайн): `spec.md` §5.12

**Файли:** змінити `spec.md` — вставити перед рядком `## 6. Browser Extension Client (\`extension/\`)`:

```markdown
### 5.12 Рев'ю PR від Dependabot (хмарний агент)

- Хмарна рутина (середовище `wbb-deps`, без секретів data-agent; пн і ср) виконує
  `docs/agent/deps-reviewer.md`: у кожен відкритий PR від Dependabot пише **один** коментар-рев'ю
  (що змінилося за чейнджлогами, стан CI з SHA, чого CI не доводить) і переписує його, коли змінилася
  голова PR або висновок будь-якої перевірки.
- Для мажорного оновлення root npm, що ламає збірку, агент один раз на PR пробує виправлення в
  окремому PR `claude/deps-<n>`; `extension/`, docker і GitHub Actions — лише коментар. Збій
  інфраструктури спробою не рахується.
- Мердж і оновлення гілок робить лише людина; агент не мерджить, не вмикає автомерж і закриває лише
  власні PR, чиє джерело Dependabot закрито. Автомерж із #435 (виправлення вразливостей) не змінюється.
- Дизайн: `docs/superpowers/specs/2026-12/2026-12-14-dependabot-reviewer-design.md`.
```

- [ ] **Крок 1:** вставити текст; `npm test && npm run typecheck` — зелено.
- [ ] **Крок 2:** коміт `docs(spec): §5.12 Dependabot reviewer agent`.

### Після задач

- Наскрізне рев'ю гілки (задачі 1–4 разом).
- `git fetch origin main && git rebase origin/main`, гейт наново, `cross-review` у WSL у фоні, PR.
  PR **не** потребує `[deploy:hold]`: код агента на хості не виконується; кроки власника (середовище,
  рутина) — у описі PR і в розділі 0 інструкції, робляться після мерджу.

# Рішення за мерджем (пін) — ядро: файл рішення, доказ мерджу, операція `decide`

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Сервіс data-agent виконує пін, який людина погодила мерджем PR: читає файл рішення з `main` через публічний API GitHub, доводить, що він прийшов змердженим PR, звіряє кожну деталь із поточним станом і викликає наявний `pinMatch`.

**Architecture:** Три частини, кожна тестується окремо: (1) сувора схема файла рішення, спільна для CI й сервісу, і лінтер у CI; (2) чистий модуль «доказ мерджу» над підмінним `fetch`; (3) операція `decide`, що з'єднує їх із наявним gate (`hydrateByBid`), опенером запису стадії 3а й `pinMatch`. Клієнт дістає команду `decide`.

**Tech Stack:** як у стадії 3а (Node 24, TypeScript, zod, better-sqlite3, Vitest); GitHub Actions для кроку лінтера.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-05-agent-decisions-pin-design.md` — читати повністю: розділи «Файл рішення», «Операція `decide`» і таблиця «Заявка → доказ» є вимогами цього плану дослівно.

**Нарізка.** Оцінка M: один PR, цей план — ядро; обв'язка (інструкція агента: коли пропонувати пін, гілка й мітка `agent:decision-review`, шаблон опису PR, виконання після мерджу; `spec.md`; створення мітки) — окремий план після наскрізного рев'ю ядра.

## Global Constraints

- Усі обмеження планів стадій 1–3а чинні (зокрема: тексти відмов лише зі списку `REFUSAL_REASONS` і ніколи не повторюють вхід; stdout клієнта — один рядок JSON; опенер запису живе один виклик, не виконує міграцій, не міняє `journal_mode`; перевірка dev/ino до і після відкриття на запис).
- `decide` приймає лише `decisionId`. Зміст рішення сервіс бере з GitHub сам; від викликача — нічого, крім id.
- Жодної нової логіки запису: пін ставить лише наявний `pinMatch` (`src/domain/pin-match.ts`), його код не міняється.
- Сумнів — відмова, ніколи запис. Жодного часткового запису: звірки стану повторюються всередині транзакції запису `IMMEDIATE` перед `pinMatch`, і будь-яка розбіжність чи помилка відкочує її цілком.
- Усі читання GitHub одного виклику прив'язані до одного sha голови `main`, отриманого першим запитом.
- Запити до GitHub — без токена, лише `GET`, лише до `https://api.github.com/repos/ysilvestrov/warsaw-beer-bot/…`, з таймаутом; id потрапляє в шлях лише після перевірки шаблоном.
- Нових ключів в env-файлі немає; міграцій схеми немає.
- У `bot.db` пишуть рівно дві операції сервісу — `apply` і `decide`; це тримає тест графа імпортів.
- Тести: точні асерти, без умов, межі й помилки, очікуване не обчислюється продакшн-логікою; жодних справжніх мережевих викликів (GitHub і Untappd — лише підмінні), `sudo`, `systemctl`; БД лише тимчасові зі справжньою схемою.
- Кожна задача закінчується повним гейтом (`npm test && npm run typecheck && npm run build`; збережи вивід тестів у файл і читай рядок `Tests`) і комітом із рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

---

### Task 1: схема файла рішення й лінтер у CI

**Files:** створити `src/domain/decision-file.ts` (+ тест), `scripts/decisions/lint.ts` (+ тест), `decisions/README.md`; змінити `package.json` (скрипт `decisions:lint`), `.github/workflows/ci.yml` (крок у джобі root), список пропуску AI-рев'ю PR (знайди, де він визначає «код, який рев'юїться», і додай `decisions/`; тест поруч).

**Interfaces — Produces:**
- `DECISION_ID_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}-pin-[0-9]+$/`; `decisionPath(id)` → `decisions/<id>.json`.
- `parseDecisionFile(raw: unknown, id: string): PinDecision` — сувора схема зі спеки (жодних зайвих полів на жодному рівні): `kind: 'pin'`; `id` дорівнює аргументу; `issue?` — додатне ціле; `beer: { id, brewery, name, abv }` (`abv` — число чи `null`); `id` у назві файла закінчується на `beer.id`; `links: { ontapRef, breweryRef }[]` без дублікатів пар (порожній список дозволено); `target: { bid, brewery, name }` (`bid` — додатне безпечне ціле, рядки непорожні); `outcome: { kind: 'set' } | { kind: 'merged', canonicalId }` (`canonicalId` ≠ `beer.id`). Порушення — `Error` з назвою поля.
- Лінтер `npm run -s decisions:lint -- [--base <ref>]`: (а) кожен `decisions/*.json` проходить `parseDecisionFile` з id з імені файла; у `decisions/` немає інших файлів, крім `README.md`; (б) з `--base`: якщо `git diff --name-only <base>...HEAD` містить хоч один шлях під `decisions/` (крім `README.md`), то **всі** змінені шляхи — під `decisions/`. Код 0 і рядок `decisions: <n> file(s) ok`; інакше код 1 і по рядку на порушення.
- CI: крок лінтера в джобі root для `pull_request` з `--base origin/${{ github.base_ref }}` (перевір, що checkout має потрібну глибину історії; якщо ні — `fetch-depth: 0` для цього джоба чи явний `git fetch` бази) і без `--base` для `push`.
- `decisions/README.md`: що це за каталог, що мердж PR із файлом — згода на запис у прод, формат, посилання на спеку.

- [ ] Тести схеми: приклад зі спеки проходить; кожне обов'язкове поле відсутнє → помилка з його назвою; зайве поле на кожному рівні → помилка; id не за шаблоном; id з іншим `beer.id`; дублікат пари в `links`; `merged` без `canonicalId`; `canonicalId` = `beer.id`; `abv: null` проходить; `bid` 0, від'ємний, дробовий.
- [ ] Тести лінтера на тимчасовому git-репозиторії: порожній каталог → ok 0 файлів; правильний файл; зіпсований JSON; зайвий файл у каталозі; PR лише з рішенням → ok; PR з рішенням і файлом коду → відмова з обома шляхами; PR лише з кодом → ok; зміна лише `decisions/README.md` разом із кодом → ok.
- [ ] Тест пропуску AI-рев'ю: PR лише з `decisions/x.json` рев'ю не запускає (тим самим способом, яким тестується пропуск документації).
- [ ] Повний гейт → коміт `feat(decisions): a decision file with a strict schema, linted in CI — a PR that carries one carries nothing else`.

### Task 2: доказ мерджу

**Files:** створити `src/data-agent/merge-proof.ts` (+ тест).

**Interfaces — Consumes:** `DECISION_ID_RE`, `decisionPath`.

**Interfaces — Produces:**
- `type MergeProof = { ok: true; content: unknown; head: string; fileCommit: string; pullRequest: number; mergeCommit: string } | { ok: false; reason: 'decision_not_merged' | 'github_unavailable' }`.
- `proveMerged(id: string, deps: { fetch: (url: string) => Promise<{ status: number; json: () => Promise<unknown> }> }): Promise<MergeProof>` — послідовність зі спеки, крок 2, усе за одним `<head>`:
  1. `GET …/commits/main` → `sha` (40 hex) = `<head>`;
  2. `GET …/contents/decisions/<id>.json?ref=<head>` → 404 → `decision_not_merged`; 200 → `content` (base64) розкодувати й `JSON.parse` (не JSON → повернути `content` як рядок: схему перевіряє викликач) ; `type` ≠ `file` → `decision_not_merged`;
  3. `GET …/commits?path=decisions/<id>.json&sha=<head>&per_page=1` → перший елемент `sha` = `<fileCommit>`; порожній список → `decision_not_merged`;
  4. `GET …/commits/<fileCommit>/pulls` → елемент із `merged_at` не `null` і `base.ref` = `main`; немає → `decision_not_merged`; кілька — найновіший за `merged_at`;
  5. `GET …/pulls/<n>/files?per_page=100` → кожен `filename` починається з `decisions/`; інакше `decision_not_merged`; 100 елементів (можлива друга сторінка) → `decision_not_merged`.
- Будь-який статус, якого крок не називає (403, 429, 5xx), відхилений `fetch`, не той тип поля у відповіді → `github_unavailable`. Жодного кешу між викликами.
- `githubFetch(timeoutMs)` — справжній `fetch` з `AbortSignal.timeout`, заголовками `accept: application/vnd.github+json` і `user-agent: wbb-data-agent`, який **відмовляє** на будь-який URL, що не починається з `https://api.github.com/repos/ysilvestrov/warsaw-beer-bot/`.

- [ ] Тести на підмінному `fetch` (таблиця «URL → відповідь», що записує виклики): щасливий шлях — точний результат і точний перелік п'яти URL у порядку, кожен після першого містить `<head>` чи отриманий з нього sha; 404 на вмісті; каталог замість файла; порожня історія; коміт без PR; PR не в `main`; PR не змерджений; PR з файлом поза `decisions/`; рівно 100 файлів; 403 і 500 на кожному з п'яти кроків → `github_unavailable`; `fetch` кидає; `sha` не 40 hex; вміст не JSON → `content` рядком і `ok: true`; id не за шаблоном → виняток до будь-якого запиту (0 викликів).
- [ ] `githubFetch`: чужий хост і чужий репозиторій → відмова без мережі (перевірити підмінним глобальним `fetch`, що його не викликано).
- [ ] Повний гейт → коміт `feat(data-agent): merge proof — a decision is read at one commit of main together with the merged PR that brought it`.

### Task 3: операція `decide`

**Files:** створити `src/data-agent/skills/decide-skill.ts` (+ тест); змінити `src/data-agent/skills/refusal.ts` (+ тест), `src/data-agent/start.ts` (+ тест), `src/data-agent/import-graph.test.ts`, тести картки/реєстру зі списком skills, `scripts/data-agent-client/cli.ts` лише настільки, наскільки вимагає вичерпний `Record` кодів (коди 23–27 у порядку причин нижче; сама команда — задача 4), `scripts/data-agent-smoke.sh` і його тест (картка має шість skills), `docs/agent/triage-fixer.md` §12 лише якщо тест-страж вимагає рядка на кожен код (рядки з позначкою «лише від `decide`» і дією зі спеки, розділ «Агент»).

**Interfaces — Consumes:** `parseDecisionFile`, `proveMerged`, `pinMatch`, gate `hydrateByBid`, `openWritableDb`, `sameDatabase`, `tapBreweryKey`, `findActiveDispositionForBeer`, `baseNormalize`.

**Interfaces — Produces:**
- `REFUSAL_REASONS` дістає в кінці, у цьому порядку: `decision_not_merged`, `decision_invalid`, `decision_stale`, `pin_would_not_hold`, `github_unavailable`.
- `decideSkill(deps: { readDb: DB; openWritable: () => DB; sameDatabase: () => boolean; prove: (id: string) => Promise<MergeProof>; gate: UntappdGate; codeRevision: DeployedRevision; log: pino.Logger; now?: () => Date }): SkillDef<{ decisionId: string }>`; `id: 'decide'`, `maxConcurrent: 1`, вхід `z.strictObject({ decisionId: z.string().regex(DECISION_ID_RE) })`.
- Порядок `run` — кроки 2–8 розділу «Операція `decide`» спеки, дослівно, включно з: перевіркою «вже виконано» (обидві гілки) до будь-якого запису й до виклику Untappd; `pin_would_not_hold` для `merged` з порожнім `links`; `hydrateByBid([bid])` через gate класом `search` (відмова gate → її причина як є); порівнянням броварні й назви цілі після `baseNormalize`; транзакцією запису `IMMEDIATE`, у якій звірки рядка, лінків, диспозиції й власника bid повторюються на хендлі запису перед `pinMatch`; результатом `pinMatch`, що не збігається з `outcome`, — виняток усередині транзакції.
- Порівняння лінків: множина пар `(ontap_ref, brewery_ref)` рядка в `match_links` проти `links` файла, де `breweryRef` файла проходить через `tapBreweryKey` (подивись, у якому вигляді `match_links.brewery_ref` зберігається, і порівнюй у тому самому).
- Відповідь: `{ decisionId, kind: 'pin', result: 'applied' | 'already_applied', pin: PinResult | null, pullRequest, mergeCommit, codeRevision }`.
- Лог: `info` після запису (`decisionId`, `pullRequest`, результат `pinMatch`); `warn` на відмову з причиною і, для `decision_stale`, **назвою поля**, що розійшлося (`beer.name`, `links`, `target.brewery`, `outcome`, …) — у лог, не у відповідь.
- `start.ts`: `decideSkill` — шостий у списку; `prove` = `(id) => proveMerged(id, { fetch: githubFetch(10_000) })`; опенер запису — той самий вираз, що й для `apply`. Тест графа імпортів: `openWritable` як ціле слово у досяжних файлах — лише в `apply-skill.ts`, `decide-skill.ts` і `start.ts`, у `start.ts` рівно двічі.

- [ ] Тести `decide-skill.test.ts` (тимчасова БД зі справжньою схемою, підмінні `prove` і gate з лічильниками викликів, справжній `openWritableDb`):
  - `set`: сирота з двома лінками → `applied`, у БД bid із джерелом `curated`, обидва лінки закріплені, рядок `enrich_failures` зник; повтор → `already_applied`, `openWritable` не викликано, `hydrate` не викликано;
  - `merged`: bid має канонічний запис → `applied` з `{kind:'merged', canonicalId, redirected}`; сироти немає, лінки на канонічному закріплені; повтор → `already_applied`;
  - кожна розбіжність → `decision_stale`, БД не змінилась, `openWritable` не викликано: назва, броварня, ABV рядка; зайвий лінк у БД; бракує лінка в БД; інший `breweryRef`; рядка немає (для `set`); bid уже має запис, а файл каже `set`; файл каже `merged` у запис A, а bid має запис B; файл каже `merged`, а bid вільний; чинна диспозиція «неактивна сирота»;
  - ціль: `hydrate` повертає `null` чи іншу назву/броварню → `decision_stale`; різниця лише в регістрі й діакритиці → проходить; gate відмовляє `budget_exhausted` і `circuit_open` → ці причини, без запису;
  - `merged` з порожнім `links` → `pin_would_not_hold`, `hydrate` не викликано;
  - гонка: підмінний gate, який **під час** `hydrate` додає до рядка новий лінк (пише в ту саму БД окремим хендлом) → `decision_stale`, новий лінк не закріплений, bid не поставлений — цей тест мусить падати, якщо прибрати повторну звірку в транзакції;
  - `prove` повертає `decision_not_merged` / `github_unavailable` → ці причини; вміст не проходить схему чи id інший → `decision_invalid`; у всіх трьох випадках до БД не дійшло (жодного читання не перевіряємо — перевіряємо, що `hydrate` і `openWritable` не викликані);
  - файл БД замінено (`sameDatabase` false) → `db_not_writable`; БД 0444 → `db_not_writable`;
  - вхід не за шаблоном (`../x`, зайве поле) → відхиляє схема; `maxConcurrent` 1;
  - лог `decision_stale` називає поле й не містить значень з файла.
- [ ] `start.test.ts`, тести картки, димовий тест: шість skills у порядку `snapshot, search, adjudicate, closeout, apply, decide`.
- [ ] Повний гейт → коміт `feat(data-agent): decide — the service pins what a merged decision file says, after checking that nothing it names has moved`.

### Task 4: клієнт `decide` і контракт у документі

**Files:** `scripts/data-agent-client/cli.ts` (+ `cli.test.ts`), `docs/data-agent.md` (§1, §5.2–§5.5, §9).

- `npm run -s data-agent -- decide --id <decisionId>`; usage дістає рядок; `--id` обов'язковий, за шаблоном `DECISION_ID_RE` (інакше usage, код 2, без мережі); код 0 — рядок JSON відповіді.
- `docs/data-agent.md`: §5.2 — команда, що сервіс перевіряє й у якому порядку, поля відповіді; §5.3 — коди 23–27; §5.4 — рядки таблиці рішень за розділом «Агент» спеки (які відмови кінцеві, які «ще не виконано»); §9 — сервіс ходить у GitHub без токена (ліміт 60/год на IP), людину за мерджем дані GitHub не доводять (П3 спеки), пін прив'язаний до написання на крані.
- [ ] Тести `cli.test.ts`: розбір аргументів (є; немає; не за шаблоном; зайвий прапорець); відображення в `{ skill: 'decide', decisionId }`; п'ять нових відмов → свої коди й `{"refused":"…"}`; успішна відповідь одним рядком.
- [ ] Повний гейт → коміт `feat(data-agent-client): decide --id, with an exit code for every refusal`.

---

## Свідомо не в цьому плані

Інструкція агента (пропозиція піна, гілка `claude/issue-<N>-decision`, мітка `agent:decision-review`, шаблон опису PR з обома пивами, розбір коментарів, виконання після мерджу, межі «один PR на прогін, п'ять рішень у PR»), `spec.md`, створення мітки — обв'язка. Рішення «зняти пін» і «перемапити» — поза спекою.

## Self-review

- Покриття спеки: «Файл рішення» й перевірка в CI — задача 1; крок 2 «доказ згоди» — задача 2; кроки 3–8, причини відмов, відповідь, лог — задача 3; клієнт і документ — задача 4; «Агент» — обв'язка.
- Імена: `decisionId`, `DECISION_ID_RE`, `parseDecisionFile`, `proveMerged`, `MergeProof`, п'ять причин відмови, `decide` — однакові в усіх задачах.
- Спільні файли: `cli.ts` — задача 3 лише таблиця кодів, задача 4 — команда; `docs/data-agent.md` — лише задача 4; `ci.yml` — лише задача 1.
- Пари: 1→2 (`DECISION_ID_RE`, `decisionPath`), 1→3 (`parseDecisionFile`), 2→3 (`MergeProof`), 3→4 (причини й коди) — типи й написання ті самі.

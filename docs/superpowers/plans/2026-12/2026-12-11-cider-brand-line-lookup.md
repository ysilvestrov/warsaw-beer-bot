# План реалізації: узгодження бренд-ліній і категорії «Cydr» у пошуку Untappd (issue #485)

Спека: `docs/superpowers/specs/2026-12/2026-12-06-cider-brand-line-lookup-design.md` (змерджено в PR #1041, поправка `a6c28b14`).
Спосіб виконання: усі задачі інлайн (мала зміна: `src/domain/untappd-lookup.ts` + тести + `spec.md`, без нових концептів поза спекою), 1 PR `Refs #485`.

## Задача 1: Відтворювальні тести для #485 та наскрізного вето алкогольного класу

Файли: `src/domain/untappd-lookup.test.ts`.

- Додати тести за розділом 3 спеки:
  - `288`: `CYDR DZIK / Cydr półsłodki` @ `4.5%` → `matched` `bid 5441672` (`Dzik Półsłodki`) проти `5540885` (`Dzik Półsłodki Gruszkowy`);
  - `11989`: `CYDR DZIK Brewery / Cydr Gruszka` @ `4.5%` → `matched` `bid 880240` (`Dzik Polska Gruszka`) проти `5540885` і `1760278` (`Gruszkowy Grójecki`), а також відмова на самотній `5540885` через `#746`;
  - `31299`: `CYDR DZIK / polski cydr` @ `4.5%` → `not_found` (зокрема відмова на `4670053` `0%` з `abv: null` у списку `Cydrownia`);
  - `32126`: `CYDR DZIK Brewery / Cydr Jabłko` @ `4.5%` → `not_found` (відмова на `4670053` і `4670055` `0%` з `abv: null`);
  - точний обхід Stage 2a (`Cydrownia / Dzik Jabłko` @ `4.5%` проти `Cydrownia — Dzik Jabłko 0%`, `abv: null`) → `not_found`;
  - збереження `5.0%` у назві кандидата при `abv: null` та при `abv: 5.0`;
  - захист голого `Cydr` від обнулення та збереження інших бренд-ліній (`CiderInn Jabłkowy` не зрізає `CiderInn` при `CYDR DZIK / Cydr Jabłko`);
  - збереження `#832` (`CYDR ROYAL / Cydr Jabłko`), `#660`, `#234` (`31271`), `#409` (`Tomatol / Bulgogi`);
  - оновлення синтетичної фікстури в тесті `#137` (`Rohozec Brewery / Rohozec Nealko` без вхідного `abv` проти `Nealko` — `abv: 0.5`).
- Перевірити, що нові тести `288`, `11989`, `31299`, `32126`, Stage 2a-обхід падають на `origin/main`.

## Задача 2: Логіка у `src/domain/untappd-lookup.ts`

Файли: `src/domain/untappd-lookup.ts`.

1. Наскрізне вето `isAlcoholClassMismatch` у `matchAgainst`:
   - Оновити `NON_ALCOHOLIC_REGEX` і додати `NON_ALCOHOLIC_CANDIDATE_NAME_REGEX` з `(?<![\d.,])0(?:[,.]0+)?%` (без голого `zero`, щоб зберегти `#484` `Zero Gravity Conehead`) і перевіряти його на `cand.beer_name`, коли `cand.abv == null || cand.abv === 0`.
   - Фільтрувати кандидатів через `!isAlcoholClassMismatch(abv, identityName, result)` на вході `matchAgainst` (перед усіма стадіями, включно зі Stage 2a).
2. У Stage 2a.5 (`strictPool`) зберегти `swappedBrandNameScore` із захистом `!isDescriptorAbvMismatch(abv, result.abv)`.
3. Симетричне зрізання категорії `cydr`/`cider` (зі збереженням ≥ 1 токена) та підтвердженого бренд-аліаса кандидата в Stage 2a.5 (`strictPool`) зі штрафом `0.03` за кожен зрізаний токен бренд-аліаса.
- Прогнати `npm test -- src/domain/untappd-lookup.test.ts`.

## Задача 3: Оновлення `spec.md`

Файли: `spec.md`.

- Доповнити розділ `lookupBeer` у `spec.md` описом симетричного зрізання `cydr`/`cider` і підтвердженого бренд-аліаса зі штрафом `0.03`/токен у Stage 2a.5 (`strictPool`), збереження `swappedBrandNameScore` з `!isDescriptorAbvMismatch`, та наскрізною фільтрацією `isAlcoholClassMismatch` на вході `matchAgainst` із перевіркою `0%`/`0,0%` у назві при `abv: null`.

## Задача 4: Повний гейт, доказ реплею та `cross-review`

- Запустити `npm run typecheck && npm test` у `/home/yuriy/projects/wt-485-impl`.
- Прогнати `npm run cross-review -- --author agy` і розібрати знахідки.
- Прогнати `replay:links` + `replay:diff` та `wbb_replay_issue` + `replay:issue-diff` для `#485` на фінальному коміті.
- Перевірити захищені шляхи, запушити гілку через `github_app_git_push`, відкрити PR `Refs #485`.

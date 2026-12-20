# План реалізації: термінальний порятунок описок у `BREWERY_NOISE` у `lookupBeer` (issue #483)

Спека: `docs/superpowers/specs/2026-12/2026-12-20-483-brewery-noise-typo-rescue-design.md` (PR #1153).
Виконання: інлайн в ізольованому worktree `/home/yuriy/projects/wt-483` (гілка `agy/issue-483-brewery-noise-typo-rescue`), кожна задача має червоний тест → мінімальну реалізацію → зелений тест.

## Задача 1: Чистий хелпер `stripBreweryNoiseTypos` у `src/domain/normalize.ts`

1. Додати червоні модульні тести в `src/domain/normalize.test.ts`:
   - очищає `BRAURIE KEESMANN Brewery` → `KEESMANN Brewery`, `Brouweriij Bosteels Brewery` → `Bosteels Brewery`, `Braurei eichhorn Brewery` → `eichhorn Brewery`, `Browaf Minister Brewery` → `Minister Brewery`;
   - повертає `null` для `Brower`, `Browars`, `Wrowar Brewing`, `BREWERS Pub`, `BrewDog`, `The Bruery`, `Mad Brewger`, `Pilsvar`, порожнього рядка.
2. Реалізувати `stripBreweryNoiseTypos(part: string): string | null` у `src/domain/normalize.ts` без зміни `normalizeBrewery` або `cleanSearchQuery`:
   - токенізує `part` через `baseNormalize(stripLegalForm(canonicalizeBreweryBrand(part)).replace(SUPERSCRIPT_FOOTNOTE, ''))`;
   - шукає токени `t` поза `BREWERY_NOISE` довжиною `>= 6`, для яких існує `n ∈ BREWERY_NOISE` (`n.length >= 6`, `t[0] === n[0]`) з `osa(t, n) === 1` або (`osa(t, n) === 2` і `consonantsWithY(t) === consonantsWithY(n)`), де `consonantsWithY(s) = s.replace(/[aeiou]/g, '')`;
   - забирає знайдені токени за нормалізованою формою та перевіряє, що `normalizeBrewery(cleaned)` має принаймні один токен довжиною `>= 4`.
3. Запустити `npm test -- src/domain/normalize.test.ts` (червоний → зелений).

## Задача 2: Термінальний крок `breweryNoiseTypoRescue` у `src/domain/untappd-lookup.ts` та `spec.md`

1. Додати червоні модульні тести в `src/domain/untappd-lookup.test.ts`:
   - порятунок `BRAURIE KEESMANN Brewery` / `Bambergen Herren` (`4.8%`) → `bid 1672` через повторний запит `"KEESMANN Bambergen Herren"`;
   - порятунок `BRAURIE KEESMANN Brewery` / `Bambergen Herren IPA` (`4.8%`) → `bid 1672` після невдалого ретраю `#353`;
   - порятунок `BRAURIE KEESMANN Brewery` / `HELL` (`4.8%`) → `bid 20175` при сторонньому хіті першого пошуку;
   - порятунок `Brouweriij Bosteels Brewery` / `Kwak` (`8.4%`) → `bid 358` із `seenCandidates` без другого мережевого запиту;
   - негативні охоронці: `Mad Brewger`, `BREWERS Pub`, `Wrowar Brewing`, `BrewDog Deutschland`, суперечність ABV, невідомий ABV кандидата при відомому ABV входу, суперечність алкогольного класу та відмова від `bareBrandTarget`.
2. Реалізувати `breweryNoiseTypoRescue` у `src/domain/untappd-lookup.ts`:
   - параметр `noiseTypoRetried = false` у `lookupBeer`;
   - перехоплення обох точок виходу `not_found` (`#271`/`#353` та фінальний вихід після `initialismRescue`) на зовнішньому виклику;
   - оцінка унікальних за `bid` `seenCandidates` без мережі, потім один прохід `lookupBeer` із `cleanedBrewery` та кешем `triedQueries` (без повторних HTTP-запитів);
   - охоронці: без `bareBrandTarget`, `!isAlcoholClassMismatch`, `!isDescriptorAbvMismatch`, відомий `result.abv` у межах `ABV_TOLERANCE` (або обидва `<= 0.7`) при `abv != null`.
3. Оновити `spec.md` описом `breweryNoiseTypoRescue` із застереженням, що `normalizeBrewery` і `/match` не змінюються.
4. Запустити `npm test -- src/domain/untappd-lookup.test.ts` (червоний → зелений).

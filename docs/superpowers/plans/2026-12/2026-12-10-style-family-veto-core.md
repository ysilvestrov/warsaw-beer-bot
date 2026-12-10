# План ядра: вето суперечності стильових родин (#1064)

Спека: `docs/superpowers/specs/2026-12/2026-12-10-style-family-veto-design.md`.
Виконання: інлайн (`superpowers:executing-plans`), кожна задача — свій коміт і повний гейт у WSL-копії.

Ядро — предикат і каталожний матчер. Периферія (`lookupBeer`, веб-фолбек, шар сиріт, `spec.md`, `replay:links`) —
окремим планом після наскрізного рев'ю ядра.

## Задача 1. Предикат `style-veto.ts`

Файли: `src/domain/style-veto.ts`, `src/domain/style-veto.test.ts`.

- `nameStyleFamilies(name, brewery): Set<string>` — токени `stripBreweryFromName(baseNormalize(stripSearchNoise(name)),
  normalizeBrewery(brewery))`; родина кожного правила `FAMILY_RULES`, ключове слово якого є цілим токеном.
  Pale Ale — `apa` або `pale` + `ale`; `india` + `pale` + `ale` — це IPA, не Pale Ale (інакше `India Pale Ale` ↔ `IPA`
  дає хибну суперечність). Sour, що прийшов лише від `pastry`, вибуває, коли є IPA, Stout чи Porter.
- `styleFamiliesContradict(a, b)` — обидві множини непорожні й не перетинаються.

Тести: Pils ↔ Porter (так); Black IPA Stout ↔ Stout (ні); порожня множина з одного боку (ні); родина лише в назві
броварні (ні); `Pale Ale` через `pale` + `ale`; `India Pale Ale` ↔ `IPA` (ні); `Pastry Stout` ↔ `Pastry Sour` (так);
`Pastry Stout` ↔ `Imperial Stout` (ні); назва лише зі стилю `Stout` ↔ `Pils` (так).

## Задача 2. Підключення в `matchPrepared`

Файли: `src/domain/matcher.ts`, `src/domain/matcher.test.ts`.

- `keepStyle(candidate)` = `!styleFamiliesContradict(input.name, input.brewery, c.name, c.brewery)`;
- фільтр у `exacts`, `anchored` і в результатах fuzzy-Searcher поряд з `keepGrade`.

Тести: П1 зі спеки дослівно — `Stu Mostów Brewery / WRCLW Pils 12,5°` → `null`; `WRCLW / WRCLW Stout` → `null` за
каталогу без Stout; з рядком `WRCLW Stout` у каталозі — він, а не Pils; регресія `WRCLW / WRCLW Pils` → 18042.

## Після ядра

Наскрізне рев'ю диффу ядра, знахідки — у план периферії.

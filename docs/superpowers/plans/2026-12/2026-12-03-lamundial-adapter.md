# План: адаптер La Mundial (`lamundial.es`)

Спека: `docs/superpowers/specs/2026-12/2026-12-03-lamundial-adapter-design.md` (затверджено 2026-12-03).
Розмір: S, один PR. Виконання: inline одним автором, без окремих виконавців — кожна задача менша за вартість диспатчу.

## Задача 1 — адаптер і фікстури

- `extension/src/sites/lamundial.ts` строго за §Зміна спеки (кроки 1–5, `CANONICAL_BREWERIES`, `SLUG_OVERRIDES`, `isNonBeerPage`).
- `extension/tests/fixtures/lamundial.html` — живий дамп `/tienda-online-cerveza/` (сторінка 1).
- `extension/tests/fixtures/lamundial.nonbeer.html` — реальні картки паків і подарункових карток.
- Перевірка: парсер на всіх 11 збережених сторінках каталогу дає ті самі `brewery`/`name`, що й таблиця проб у спеці.

## Задача 2 — тести й реєстрація

- `extension/src/sites/lamundial.test.ts` — квірки з переліку спеки, точні асерції.
- `registry.ts` / `registry.test.ts`, `manifest.config.ts` / `manifest.test.ts`, `popup/supported-shops.ts` / `supported-shops.test.ts`.

## Задача 3 — документація та скріншоти

- `spec.md` §6, `extension/CHANGELOG.md` (`## [Unreleased]`), `docs/extension-install-{uk,en}.md` (La Mundial + лічильник `13`), `site/index.html`, `scripts/render-docs.test.ts`.
- Перезняти `site/assets/popup-supported-shops-{collapsed,expanded}.png`.

## Задача 4 — гейт і PR

- Rebase на `origin/main`, повний гейт root + extension (тести, typecheck, build, build:store).
- `npm run cross-review -- --author agy`, PR у `66Ton99/warsaw-beer-bot`.

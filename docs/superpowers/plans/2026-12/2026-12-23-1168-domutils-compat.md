# План: прокладка для `domutils` (#1168)

Спека: `docs/superpowers/specs/2026-12/2026-12-23-1168-domutils-compat-design.md` (затверджено 2026-12-23).
Один PR, чотири задачі, усі інлайн; обв'язки після ядра немає.

1. **Тести, прокладка, залежності кореня.** `scripts/domutils-compat.test.ts` — спершу червоний на старих
   залежностях; `deploy/vendor/domutils-compat/`, архів через `npm pack`, `package.json` і lockfile кореня,
   рядок у `tsconfig.scripts.json`. Доказ: тест зелений, `npm audit --omit=dev` — 0.
2. **Розширення.** `extension/src/local/domutils-compat.test.ts`, `extension/package.json`, lockfile.
   Доказ: тест зелений, `npm audit` — 0, тести, typecheck і збірка проходять.
3. **Доставка.** `deploy/image/Dockerfile` копіює архів перед `npm ci --omit=dev`; чотири файли в точному
   списку `scripts/deploy-rsync.test.ts`. Доказ: кроки `RUN` залежностей, виконані поза Docker, і job
   `image` у CI (Docker локально немає).
4. **`spec.md`** — рядок `cheerio` і опис образу.

Далі: повний гейт (корінь окремо від розширення), перехресне рев'ю, PR без `[deploy:hold]`, у якому
перевіряється журнал кроку аудиту job `image` — на PR він лише анотує й job не валить.

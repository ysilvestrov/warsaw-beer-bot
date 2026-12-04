# Локальний MCP-сервер для підключення Antigravity до A2A та GitHub App

Дата: 2026-12-04
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ af5c5c2 (author: agy) — 3 findings: 3 fixed, 0 rejected

Автор: Antigravity (Gemini)

## Для власника

**Мета.** Перенести робочий локальний Stdio MCP-міст (`wbb-agent`) у репозиторій (`scripts/agent-mcp/`), щоб код обгортки над `wbb-data-agent` (A2A) і GitHub App (`wbb-triage-fixer`) версіонувався разом із `scripts/data-agent-client/`, перевірявся TypeScript і тестами та не містив захардкоджених локальних шляхів або секретів.

**Що зміниться для тебе.**
- У кореневому `package.json`, CI, на проді та в `.env` сервера нічого не змінюється; мердж не потребує `[deploy:hold]`.
- На твоїй машині ти один раз оновиш команду в `~/.gemini/config/mcp_config.json` на запуск `scripts/agent-mcp/server.ts` через наявний `tsx` із `node_modules` (без окремого `npm install`, бо `@modelcontextprotocol/sdk` і `zod` уже є в кореневому `package.json`), та за потреби задаси `WBB_CONFIG_DIR` / `WBB_REPO_DIR` у `env` цього конфігу.
- Секрети (`DATA_AGENT_PUBLIC_URL`, `DATA_AGENT_TOKEN`, приватний `.pem`-ключ GitHub App і `mcp_config.json`) лишаються поза репозиторієм у `~/.config/wbb/`.

**На чому стоїть рішення.**
- Усі інструменти моста вже перевірено вживу в цій сесії: `closeout` (`#1010`), `snapshot`, `search`, `hydrate`, `deployed`, `wbb_replay_issue` через WSL (`WSLENV`), а також `github_app_git_push` і `github_app_request` під `wbb-triage-fixer[bot]` (`PR #1026`, `PR #1027`) `[проба]` (П1).
- `@modelcontextprotocol/sdk` (`^1.32.2`), `zod` (`^4.6.7`) і `tsx` (`^4.23.15`) уже входять до залежностей кореневого `package.json`, тож окремий `package.json` у підтеці не потрібен і нових залежностей не додається `[проба]` (П2).
- `docs/agent/triage-fixer.md` зацементовано тестами `scripts/agent-instruction.test.ts` під `AGENT_APP=claude` і гілки `claude/issue-*`, тож ця спека не змінює `triage-fixer.md` `[проба]` (П3).
- Секрети ніколи не передаються в промпт або в оточення термінала агента; у виводі інструментів вони маскуються як `[REDACTED]` `[вимога власника]`.

**Ключові рішення.**
1. **Тека `scripts/agent-mcp/` на базі наявних залежностей кореневого `package.json`** (`core.ts`, `core.test.ts`, `server.ts`, `.env.example`), усе в `tsconfig.scripts.json`. Відкинуто: окремий `package.json` у підтеці — `@modelcontextprotocol/sdk` і `zod` уже встановлені в корені, тож дублювання зайве.
2. **Розділення на чисте тестоване ядро (`core.ts`) і тонкий MCP-вхід (`server.ts`).** Відкинуто: монолітний `.mjs` поза `tsconfig.scripts.json` — тоді регресії в маскуванні секретів, фільтрі запитів GitHub чи валідації гілок не ловить гейт.
3. **Усі шляхи й ідентифікатори конфігуруються через `env` процесу MCP-сервера з дефолтами через `os.homedir()`**, без хардкоду `C:\Users\yuriy\...`. Відкинуто: жорсткі локальні шляхи — ламаються на іншій машині або в чистому Linux.
4. **Обмеження запису GitHub App на рівні HTTP-методу й маршруту (`isAllowedGitHubRequest`)**: `GET` дозволено в межах `/repos/<owner>/<repo>/...`, а запис (`POST`/`PATCH`/`PUT`/`DELETE`) — лише в `/issues*` та `/pulls*` (окрім `/pulls/<n>/merge`), без `/git/...`; пуш гілок іде виключно через `github_app_git_push`, який пропускає лише `^(agy|claude)/issue-[0-9]+-[a-z0-9-]+$`. Відкинуто: пропускати будь-який запис у `/repos/<owner>/<repo>/...`, бо це дозволило б `PATCH /git/refs/heads/main` або мердж PR.
5. **`docs/agent/triage-fixer.md` не чіпаємо.** Відкинуто: переписувати його під двох раннерів — це ламає контракти `scripts/agent-instruction.test.ts` і виходить за межі задачі.
- Розглянуто стандартне: запуск `npm run -s data-agent` через `npm` у `cmd.exe` — відкинуто, бо `package.json` використовує POSIX-синтаксис `NODE_USE_ENV_PROXY=1 tsx ...`, який падає на Windows, а нативна збірка `better-sqlite3` на Windows без VS Build Tools відсутня; тому `server.ts` запускає `node node_modules/tsx/dist/cli.mjs` напряму (а для WSL-шляхів `/...` — через `wsl.exe` з `WSLENV`).

**Що стане гірше.**
- У `tsconfig.scripts.json` додається ще один локальний інструмент (`scripts/agent-mcp/`), який на проді не запускається, але перевіряється на кожному CI.
- На Windows запуск через WSL (`cwd` виду `/home/...`) спирається на наявність `wsl.exe` і Node у WSL.

**Оцінка.** Власник: M. Автор: S (1 PR, 3 завдання: 40% — `core.ts` і `core.test.ts` у `tsconfig.scripts.json`; 40% — `server.ts` і `.env.example`; 20% — `spec.md`, локальний smoke-тест і гейт). Дешевшого варіанта в репо немає; варіант поза репо (`XS` — лишити в `~/.config/wbb/mcp/`) втрачає версіонування разом із `data-agent-client`, typecheck і тести.

**Питання до власника.** Немає.

## Тіло

### Проби

**П1 (живий прогін у сесії 03–04.12.2026):**
- `data_agent_closeout(1010)` → `exitCode: 0`, `ready: false`, `codeRevision: "11864a3c0eff8d1249fa54aa0d10d65704fe7c69"`.
- `data_agent_snapshot` → `exitCode: 0`, `bytes: 20054016`, `schemaVersion: 52`, `fileSha256: "d661f77d…"`.
- `data_agent_search("Tabun Angielski Sad")` → `exitCode: 0`, `bid: 5780748`.
- `data_agent_hydrate([5780748])` → `exitCode: 0`, `beer_slug: "tabun-angielski-sad"`.
- `data_agent_deployed("6aedcd1c69bd4d11cd15412c8676e2712c743b16")` → `exitCode: 20`, `contains: false`, `revision: "11864a3c…"`.
- `wbb_replay_issue` у WSL (`/home/yuriy/projects/warsaw-beer-bot` і `/home/yuriy/projects/wbb-919-fix`) через `WSLENV` → `exitCode: 0`, `newlyRescued: [68166]`.
- `github_app_git_push` та `github_app_request` під App ID `6045812` (`wbb-triage-fixer[bot]`) → `PR #1026`, `PR #1027`.

**П2 (`package.json`):**
- Кореневий `package.json` уже містить у `dependencies`: `"@modelcontextprotocol/sdk": "^1.32.2"`, `"tsx": "^4.23.15"`, `"zod": "^4.6.7"`.

**П3 (`scripts/agent-instruction.test.ts`):**
- Тести на рядках 52–60 жорстко перевіряють `AGENT_APP=claude` і відсутність інших значень у `docs/agent/triage-fixer.md`.

### Склад `scripts/agent-mcp/`

- `scripts/agent-mcp/core.ts` (включено в `tsconfig.scripts.json`, лише `node:*`):
  - `loadEnvFile(path)` — парсер `.env`;
  - `resolveConfig(env, homedir)` — конфіг із `WBB_CONFIG_DIR` (дефолт `<homedir>/.config/wbb`), `WBB_REPO_DIR` (дефолт `process.cwd()`), `DATA_AGENT_PUBLIC_URL` (fallback `DATA_AGENT_URL`), `DATA_AGENT_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_REPO`;
  - `redactSecrets(text, secrets)` — заміна токенів довжиною ≥ 8 символів на `[REDACTED]`;
  - `isAllowedGitHubRequest(method, path, repo)` — `GET` у межах `/repos/<owner>/<repo>/...` (без `..`), запис (`POST`/`PATCH`/`PUT`/`DELETE`) — лише в `/repos/<owner>/<repo>/issues*` і `/repos/<owner>/<repo>/pulls*` із забороною `/pulls/<n>/merge` та `/git/...`;
  - `isAllowedAgentBranch(branch)` — `^(agy|claude)/issue-[0-9]+-[a-z0-9-]+$`;
  - `assertSafeCwd(cwd, defaultRepoDir)` — валідація Windows або WSL (`/…`) шляху;
  - `createAppJwt(appId, pem, nowSec)` — підпис RS256 через `node:crypto`.
- `scripts/agent-mcp/core.test.ts`: Vitest-тести на кожну чисту функцію.
- `scripts/agent-mcp/server.ts` (включено в `tsconfig.scripts.json`): тонкий Stdio MCP-сервер поверх `@modelcontextprotocol/sdk` і `zod`, що викликає `core.ts` і реєструє інструменти `data_agent_*`, `wbb_replay_issue`, `github_app_request`, `github_app_git_push`.
- `scripts/agent-mcp/.env.example`: шаблон конфігурації без секретів.
- `spec.md`: короткий опис `scripts/agent-mcp/` у переліку скриптів.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Секрети не потрапляють у відповіді MCP-інструментів | `redactSecrets` у `core.ts` | Юніт-тести на маскування `DATA_AGENT_TOKEN` і installation token у stdout/stderr/помилках | сильна |
| Записи GitHub App обмежені `issues`/`pulls` (без `merge` і `git/refs`) та гілками агента | `isAllowedGitHubRequest`, `isAllowedAgentBranch` у `core.ts` | Юніт-тести на відхилення `PATCH /git/refs/heads/main`, `PUT /pulls/*/merge`, сторонніх репо, `..` і довільних гілок | сильна |
| Код `scripts/agent-mcp/` типізований і протестований без нових залежностей | `tsconfig.scripts.json`, `package.json` | Прогін `npm run typecheck && npm test` після фінальної правки | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: `isAllowedGitHubRepoPath` не блокує `PATCH /git/refs/heads/main` або `PUT /pulls/*/merge` | виправлено | Замінено на `isAllowedGitHubRequest(method, path, repo)`: `GET` лише в репо, запис — лише в `/issues*` і `/pulls*` із явною забороною `/pulls/*/merge` і `/git/...` |
| 2 | 2: у кореневому `package.json` уже є `@modelcontextprotocol/sdk`, `zod` і `tsx` | виправлено | Перевірено `package.json`: прибрано окремий `scripts/agent-mcp/package.json` і хибну тезу про ізоляцію прод-залежностей; `server.ts` теж іде в `tsconfig.scripts.json` |
| 3 | 2: П1 у Тілі не містить результатів для `search`, `hydrate`, `snapshot`, `deployed` | виправлено | Додано точні зафіксовані виводи всіх чотирьох викликів із цієї сесії |


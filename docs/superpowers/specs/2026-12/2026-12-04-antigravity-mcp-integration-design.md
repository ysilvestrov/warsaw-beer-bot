# Локальний MCP-сервер для підключення Antigravity до A2A та GitHub App

Дата: 2026-12-04
Статус: чернетка
Spec-review: (очікує)

Автор: Antigravity (Gemini)

## Для власника

**Мета.** Перенести робочий локальний Stdio MCP-міст (`wbb-agent`) у репозиторій, щоб код обгортки над `wbb-data-agent` (A2A) і GitHub App (`wbb-triage-fixer`) версіонувався разом із `scripts/data-agent-client/`, перевірявся тестами й не містив захардкоджених локальних шляхів або секретів.

**Що зміниться для тебе.**
- На проді, у CI, у кореневому `package.json` та в `.env` сервера нічого не змінюється; мердж не потребує `[deploy:hold]`.
- На твоїй машині ти один раз оновиш шлях у `~/.gemini/config/mcp_config.json` на файл у репозиторії (та за потреби вкажеш `WBB_CONFIG_DIR` / `WBB_REPO_DIR` у `env` цього конфігу) і зробиш `npm install` у `scripts/agent-mcp/`.
- Секрети (`DATA_AGENT_PUBLIC_URL`, `DATA_AGENT_TOKEN`, приватний `.pem`-ключ GitHub App і `mcp_config.json`) лишаються поза репозиторієм у `~/.config/wbb/`.

**На чому стоїть рішення.**
- Код MCP-сервера вже перевірено вживу на `wbb-data-agent` (`closeout`, `search`, `hydrate`, `snapshot`, `deployed`), `replay:issue` через WSL (`WSLENV`) та `wbb-triage-fixer[bot]` (`PR #1026`, `PR #1027`) `[проба]` (П1).
- Окремий `package.json` у підтеці без додавання залежностей у корінь уже використовується в репо (`scripts/fest-eye/`), де чиста логіка винесена для `tsconfig.scripts.json` і Vitest, а зовнішні пакети живуть локально в підтеці `[проба]` (П2).
- `deploy/rsync-filter` копіює `+ /scripts/***`, але прод-збірка виконує `npm ci --omit=dev` лише в корені, тож `@modelcontextprotocol/sdk` зі `scripts/agent-mcp/package.json` на прод не потрапляє `[проба]` (П3).
- `docs/agent/triage-fixer.md` зацементовано тестами `scripts/agent-instruction.test.ts` під `AGENT_APP=claude` і гілки `claude/issue-*`, тож ця спека не змінює `triage-fixer.md` `[проба]` (П4).
- Секрети ніколи не передаються в промпт або в оточення термінала агента; у виводі інструментів вони маскуються як `[REDACTED]` `[вимога власника]`.

**Ключові рішення.**
1. **Ізольована тека `scripts/agent-mcp/` зі своїм `package.json` і `package-lock.json`**, без залежностей у кореневому `package.json`. Відкинуто: додати `@modelcontextprotocol/sdk` у корінь — це роздуває прод-залежності, CI й образ бота заради локального інструмента розробника.
2. **Розділення на чисте ядро (`core.ts`, без зовнішніх залежностей — у `tsconfig.scripts.json` і Vitest) та тонкий MCP-вхід (`server.mjs`).** Відкинуто: тримати все в одному монолітному `.mjs` без тестів — тоді регресії в `redact`, фільтрі шляхів GitHub API чи валідації гілок не ловить гейт.
3. **Усі шляхи й ідентифікатори конфігуруються через `env` процесу MCP-сервера з дефолтами через `os.homedir()`**, без хардкоду `C:\Users\yuriy\...`. Відкинуто: жорсткі локальні шляхи — ламаються на іншій машині або в чистому Linux.
4. **`docs/agent/triage-fixer.md` не чіпаємо.** Відкинуто: переписувати його під двох раннерів — це ламає контракти `scripts/agent-instruction.test.ts` і виходить за межі задачі.
- Розглянуто стандартне: запуск `npm run -s data-agent` через `npm` у `cmd.exe` — відкинуто, бо `package.json` використовує POSIX-синтаксис `NODE_USE_ENV_PROXY=1 tsx ...`, який падає на Windows, а нативна збірка `better-sqlite3` на Windows без VS Build Tools відсутня; тому `core.ts`/`server.mjs` запускає `node node_modules/tsx/dist/cli.mjs` напряму (а для WSL-шляхів `/...` — через `wsl.exe` з `WSLENV`).

**Що стане гірше.**
- У репозиторії з'являється ще одна підтека зі своїм `package.json` (`scripts/agent-mcp/`), де `npm install` розробник запускає окремо від кореневого `npm ci`.
- `scripts/agent-mcp/server.mjs` (тонка обв'язка над `@modelcontextprotocol/sdk`) не перевіряється кореневим `tsc`, як і `scripts/fest-eye/main.ts`; гейт перевіряє лише `core.ts`.

**Оцінка.** Власник: M. Автор: S (1 PR, 3 завдання: 40% — виділення та тести `core.ts` у `tsconfig.scripts.json`; 40% — `server.mjs`, `package.json`, `.env.example`; 20% — документація в `spec.md`, локальний smoke-тест і гейт). Дешевшого варіанта в репо немає; варіант поза репо (`XS` — лишити в `~/.config/wbb/mcp/`) втрачає версіонування разом із `data-agent-client`, typecheck і тести.

**Питання до власника.** Немає.

## Тіло

### Проби

**П1 (живий прогін у сесії 03–04.12.2026):**
- `data_agent_closeout(1010)` → `exitCode: 0`, `ready: false`.
- `wbb_replay_issue` у WSL (`/home/yuriy/projects/warsaw-beer-bot` і `/home/yuriy/projects/wbb-919-fix`) через `WSLENV` → `exitCode: 0`, `newlyRescued: [68166]`.
- `github_app_git_push` та `github_app_request` під App ID `6045812` (`wbb-triage-fixer[bot]`) → `PR #1026` і `PR #1027`.

**П2 (`tsconfig.scripts.json`):**
- Рядок 33–35 показує прецедент `scripts/fest-eye/schedule.ts` (чисте ядро в `tsconfig.scripts.json`) поруч із `main.ts`, який бере залежності з власної теки.

**П3 (`deploy/rsync-filter`):**
- Файл містить `+ /scripts/***`, тому `scripts/agent-mcp/` їде на хост як вихідний код, але `deploy.sh` робить `npm ci --omit=dev` лише в корені, не зачіпаючи `scripts/agent-mcp/package.json`.

**П4 (`scripts/agent-instruction.test.ts`):**
- Тести на рядках 52–60 жорстко перевіряють `AGENT_APP=claude` і відсутність інших значень у `docs/agent/triage-fixer.md`.

### Склад `scripts/agent-mcp/`

- `scripts/agent-mcp/package.json` + `package-lock.json`: єдина залежність `@modelcontextprotocol/sdk` (`zod` іде транзитивно або явно в `dependencies`).
- `scripts/agent-mcp/core.ts` (включено в `tsconfig.scripts.json`, без зовнішніх залежностей — лише `node:*`):
  - `loadEnvFile(path)` — парсер `.env`;
  - `resolveConfig(env, homedir)` — конфіг із `WBB_CONFIG_DIR` (дефолт `<homedir>/.config/wbb`), `WBB_REPO_DIR` (дефолт `<cwd>`), `DATA_AGENT_PUBLIC_URL` (fallback `DATA_AGENT_URL`), `DATA_AGENT_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_REPO`;
  - `redactSecrets(text, secrets)` — заміна токенів довжиною ≥ 8 символів на `[REDACTED]`;
  - `isAllowedGitHubRepoPath(path, repo)` — перевірка `/repos/<owner>/<repo>` або `/repos/<owner>/<repo>/...` без `..` чи query-підмін;
  - `isAllowedAgentBranch(branch)` — `^(agy|claude)/issue-[0-9]+-[a-z0-9-]+$`;
  - `assertSafeCwd(cwd, defaultRepoDir)` — валідація Windows або WSL (`/…`) шляху;
  - `createAppJwt(appId, pem, nowSec)` — підпис RS256 через `node:crypto`.
- `scripts/agent-mcp/core.test.ts`: Vitest-тести на кожну чисту функцію (парсинг `.env`, редагування токенів, захист від path traversal у `github_app_request`, фільтр гілок, JWT-структуру).
- `scripts/agent-mcp/server.mjs`: тонкий Stdio MCP-сервер, що імпортує `core.ts` (через `node` із `tsx` або збірку/вбудований strip-types Node 24+) і реєструє інструменти `data_agent_*`, `wbb_replay_issue`, `github_app_request`, `github_app_git_push`.
- `scripts/agent-mcp/.env.example`: шаблон конфігурації без секретів.
- `spec.md`: короткий опис `scripts/agent-mcp/` у переліку скриптів.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Секрети не потрапляють у відповіді MCP-інструментів | `redactSecrets` у `core.ts` | Юніт-тести на маскування `DATA_AGENT_TOKEN` і installation token у stdout/stderr/помилках | сильна |
| GitHub App запити обмежені одним репозиторієм і гілками агента | `isAllowedGitHubRepoPath`, `isAllowedAgentBranch` у `core.ts` | Юніт-тести на відхилення сторонніх репо, `..`, `main` і довільних гілок | сильна |
| Кореневий `typecheck` і `npm test` перевіряють логіку без змін прод-залежностей | `tsconfig.scripts.json`, `package.json` | Прогін `npm run typecheck && npm test` після фінальної правки | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|


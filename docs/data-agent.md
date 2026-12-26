# Data-agent (`wbb-data-agent`): розгортання, експлуатація, контракт для викликача

Дизайн: `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md`.
Інваріанти — `spec.md`, розділ «Data-agent». Цей документ — процедури й контракт.

Два читачі:

| Хто | Що читати |
|---|---|
| Власник / оператор хоста | §1, §2 (перше розгортання), §3 (конфігурація), §4 (бюджет), §7 (вердикти вручну — запасний шлях), §8 (експлуатація), §9 (обмеження) |
| Автор інструкції агента (`docs/agent/triage-fixer.md`, стадія 2) | §1, §4, §5 (контракт CLI і таблиця рішень), §6 (доказ реплею), §9 |

Терміни, які далі вживаються в одному значенні:

- **gate-виклик** — один виклик пошуку Untappd через сервіс (`search` або `hydrate` за bid). Саме
  gate-виклики рахує денний бюджет; один gate-виклик — до двох HTTP-запитів (§4).
- **слот** — один gate-виклик із денного бюджету.
- **клас** — до якого лічильника записується слот: `search` (разові пошуки агента й `replay:issue`)
  або `adjudicate` (проба рядків issue на сервері).
- **зліпок** — SQLite-файл, зібраний skill-ом `snapshot` з allowlist таблиць і колонок прод-БД.
- **курсор** — `--after-beer-id`: `adjudicate` бере лише рядки issue з більшим `beer_id`.
- **тека стану** — `DATA_AGENT_STATE_DIR`, типово `/var/lib/wbb-data-agent`.

## 1. Що це і чого воно не вміє

`wbb-data-agent` — окремий процес (`dist/data-agent/index.js`, юніт `deploy/wbb-data-agent.service`)
під власним користувачем ОС `wbb-data-agent`. Він стоїть біля прод-БД і дає агентові, що працює
поза прод-нодою, сім іменованих операцій (skills) через A2A v1.0: `snapshot`, `search`,
`adjudicate`, `closeout`, `apply`, `decide`, `run-start`. Слухає `127.0.0.1:<DATA_AGENT_PORT>`; назовні — через наявний тунель
Cloudflare на окремому хостнеймі.

Чого він не вміє — за побудовою, а не за домовленістю:

- **Писати в `bot.db`, окрім трьох шляхів.** Основний хендл БД — `readonly: true`. Пишуть у `bot.db`
  рівно три операції, `apply`, `decide` і `run-start`: кожна окремим хендлом, який живе лише один її виклик.
  `run-start` пише лише один рядок `agent_runs` (`agent`, час сервісу) — облік старту прогону агента для
  щоденного статусу; ім'я агента — слово викликача (токен спільний).
  `apply` пише лише маркери вердикту, який цей самий сервер видав (`adjudicate`) і який ще свіжий та
  виміряний тим самим кодом. `decide` ставить лише пін наявним `pinMatch` або переносить названі
  рядки `enrich_failures` з одного `orphan-triage` issue на інше — і лише те, що людина погодила
  мерджем файла `decisions/<id>.json` у `main` і що досі відповідає стану БД, Untappd (пін) чи GitHub
  (перемап) (§5.2). Це межа коду, а не ОС: щойно хост видав сервісу право запису в `bot.db`, ОС дозволяє
  процесові будь-який запис у цю БД, а викликач із токеном досягає лише `apply`, `decide` і `run-start`. Без прав
  на запис, виданих на хості, усі три чесно відмовляють `db_not_writable`. Решту сервіс записує лише
  у свою теку стану.
- **Виконувати довільне.** Немає SQL-skill-а, немає виконання коду викликача; запит, що не
  називає зареєстрований skill, отримує `unknown skill`. Набір skills складається лише в
  `src/data-agent/start.ts`.
- **Думати.** Жодної LLM: кожна відповідь детермінована кодом.
- **Бачити ключі бота.** Власна вузька схема оточення (§3); `loadEnv` бота не викликається,
  Telegram-токена в нього немає.
- **Працювати в двох екземплярах.** Денний бюджет у теці стану правильний, лише поки нею
  користується рівно один процес. Другий екземпляр на тій самій теці (вручну, з чекауту, іншим
  юнітом) ламає і стелю, і резерв.

Падіння або відсутність data-agent бота не зачіпає: між юнітами немає `Requires=`/`PartOf=`/
`BindsTo=`, `After=` лише впорядковує старт.

## 2. Перше розгортання (кроки людини)

Це кроки `[deploy:hold]` для PR, що приносить юніт. Кожен крок має перевірку; не переходь до
наступного, доки перевірка не пройшла.

Порядок тут обернений відносно звичного «спершу кроки, потім `deploy.sh`»: **спершу деплой** — новий
крок `deploy.sh` мовчки пропускається, поки юніта немає, а скрипт встановлення відмовляє, поки на хості
немає точки входу `dist/data-agent/index.js`.

| № | Крок | Перевірка |
|---|---|---|
| 1 | Змерджити PR і **першим ділом** задеплоїти: `bash deploy/deploy.sh` з основного чекауту | `test -f /opt/warsaw-beer-bot/dist/data-agent/index.js && echo ok` |
| 2 | З операторського чекауту на тому самому коміті: `sudo bash deploy/install-data-agent.sh`. Перший запуск створює системного користувача `wbb-data-agent` (без дому, `nologin`) і теку `/etc/wbb-data-agent` (root, 0755), потім зупиняється з кодом 1, бо env-файлу ще немає, і друкує, як його створити | `id wbb-data-agent`; `stat -c '%U %a' /etc/wbb-data-agent` → `root 755` |
| 3 | Створити `/etc/wbb-data-agent/data-agent.env` зі зразка `deploy/data-agent.env.example` (власник `wbb-data-agent`, режим 600) — **саме тут**, не в `/etc/warsaw-beer-bot/`, де `deploy.sh` на кожному деплої переписує власника на користувача бота:<br>`sudo install -m 600 -o wbb-data-agent -g wbb-data-agent deploy/data-agent.env.example /etc/wbb-data-agent/data-agent.env`<br>`sudoedit /etc/wbb-data-agent/data-agent.env` — **обов'язково заповнити** `DATA_AGENT_TOKEN` (`openssl rand -hex 32`) і `DATA_AGENT_PUBLIC_URL` (https, без `/` у кінці): у зразку вони порожні, і без них скрипт встановлення відмовляє (називає ключ, не значення); також три ключі пошуку, скопійовані з `/etc/warsaw-beer-bot/.env` | `stat -c '%U %a' /etc/wbb-data-agent/data-agent.env` → `wbb-data-agent 600` |
| 4 | Ще раз `sudo bash deploy/install-data-agent.sh`: перевіряє обидва ключі, ставить `/etc/sudoers.d/wbb-data-agent` (через `visudo -cf`, до юніта), юніт, право запису на три файли БД (нижче, «Оновлення до стадії 3а»), `daemon-reload`, `enable --now` і одразу дивиться `systemctl is-active` (не `active` — рядок `FAIL` з підказкою `systemctl status wbb-data-agent` і код 1). Потім перевірити правило sudoers: `sudo -k; sudo -n -l /usr/bin/systemctl restart wbb-data-agent` | останній рядок перед «next steps» — `systemd: wbb-data-agent is active`; команда `sudo -n -l` друкує шлях команди без запиту пароля |
| 5 | Дашборд Cloudflare → наявний тунель → Public Hostname: хост із `DATA_AGENT_PUBLIC_URL` → сервіс `http://127.0.0.1:<DATA_AGENT_PORT>` (типово 3100). Перевірити, що жодна політика Cloudflare Access на всю зону не покриває цей хостнейм | `curl -s <DATA_AGENT_PUBLIC_URL>/healthz` → `{"ok":true,"revision":…,"uptimeSeconds":…}` (а не сторінка входу Access); `revision` — sha коміту, з якого `deploy.sh` зібрав `dist/`, або `null` (§8); `uptimeSeconds` — скільки цілих секунд працює процес |
| 6 | Як оператор, з чекауту: `bash scripts/data-agent-smoke.sh --issue <n>` (`<n>` — будь-яке issue `orphan-triage`) — **не витрачає бюджету**: `closeout`, порожня сторінка `adjudicate`, чий `applyWritable` — єдина перевірка права запису зсередини юніта, і `decide` неіснуючого рішення (два запити GitHub), чий код 23 доводить, що сервіс дістає GitHub. Потім один раз `bash scripts/data-agent-smoke.sh --with-search` (витрачає один слот `search`). За бажанням і `--with-hydrate` разом із `--with-search` (ще один слот); `--adjudicate` — лише свідомо: витрачає бюджет і лишає файл вердиктів, який треба застосувати або викинути (§7) | останній рядок `all checks passed`, код 0 |
| 7 | У хмарному середовищі `wbb-agent` додати network secret (Bearer = `DATA_AGENT_TOKEN`) рівно на хост із `DATA_AGENT_PUBLIC_URL` | з хмарної сесії `DATA_AGENT_URL=<DATA_AGENT_PUBLIC_URL> npm run -s data-agent -- closeout --issue <n>` — код 0 і один рядок JSON |
| 8 | Наступний звичайний деплой | у виводі `deploy.sh` немає рядка `WARNING:` про `wbb-data-agent` |

### Оновлення до стадії 3а (право запису для `apply`)

Кроки `[deploy:hold]` для PR, що приносить ACL-грант (юніт з `ReadWritePaths=`, крок grant у
скрипті встановлення, `db-snapshot.sh`, що зберігає режим). Сервіс уже встановлено (кроки 1–8
вище пройдено).

| № | Крок | Перевірка |
|---|---|---|
| 1 | З операторського чекауту на змердженому коміті: `sudo bash deploy/install-data-agent.sh` | рядки `grant: …` для теки й `bot.db`, далі `grant: verified with getfacl — wbb-data-agent may write N existing database file(s), not the directory` і `systemd: wbb-data-agent was running; enabled and restarted` |
| 2 | `sudo bash deploy/install-autodeploy.sh` — встановлена копія `/usr/local/bin/wbb-db-snapshot` змінилася (відновлення зберігає режим `bot.db`, §8); поки копія стара, автодеплой чекає й щодня про це каже | `cmp deploy/db-snapshot.sh /usr/local/bin/wbb-db-snapshot && echo same` → `same` |
| 3 | `bash deploy/deploy.sh` з основного чекауту | у виводі немає рядка `WARNING:` про `wbb-data-agent` |
| 4 | `bash scripts/data-agent-smoke.sh --issue <n>` | `ok   agent-card` (шість skills), `ok   bot-db-grant`, `ok   apply-writable`, останній рядок `all checks passed` |
| 5 | Зачекати 20 хвилин після кроку 3: `deploy.sh` перезапустив сервіс, і `deployed` відповідає «ще не устоялось» (код 22), доки процес не пропрацює 1200 с | `curl -s https://<адреса>/healthz` показує `uptimeSeconds` ≥ 1200 |
| 6 | Якщо на issue, що чекає закриття, стоїть `agent:needs-human`, поставлена прогоном до цього деплою (зупинка «передачу завершено, `ready: false`»), — зняти мітку | на issue лишається лише `agent:in-progress` |

Що робить крок grant (і кожен повторний запуск скрипта):

- потрібні `setfacl`/`getfacl`; немає — `ERROR … sudo apt-get install acl`, код 1, нічого з цього
  кроку не змінено (юніт до того вже встановлено, `daemon-reload` ще не було);
- `bot.db` мусить існувати й бути звичайним файлом (не посиланням); `-wal`/`-shm`, якщо є, — теж;
  інакше `ERROR`, код 1, нічого не змінено;
- до будь-якого `setfacl` відмовляє (`FAIL grant: <шлях> … The grant was not made.`, код 1, нічого
  не змінено), якщо теку може писати хтось, крім бота й root: `other` з `w` у режимі теки, група теки з
  `w` у її дійсних правах (`group::`, з урахуванням маски; підказка `sudo chmod g-w`), доступовий
  запис сервісу з `w` на теці, або **будь-який інший іменований** запис (`user:<ім'я>`,
  `group:<ім'я>`, доступовий чи типовий) на теці чи на `bot.db`/`-wal`/`-shm`. Грант розрахований на
  теку, де сервіс — єдиний іменований принципал: `setfacl -m` перераховує маску з усіх записів класу
  групи й поруч з чужим записом міг би дати йому запис; підказка в рядку каже, який запис прибрати;
- типовий (default) запис `u:wbb-data-agent:rw-` на теці `/var/lib/warsaw-beer-bot` — `-wal` і
  `-shm`, які бот створить пізніше, успадковують його; доступовий запис `u:wbb-data-agent:rw-` на
  `bot.db` і на кожному з `bot.db-wal`, `bot.db-shm`, що існує. Типовий запис ставиться **першим**, а
  `-wal`/`-shm` шукаються після нього: файл, який SQLite створить далі, успадкує запис, а створений
  раніше потрапить у пошук. Файл, знайдений лише цим другим пошуком, до будь-якого `setfacl` на файлах
  БД проходить ту саму перевірку на чужі іменовані записи. Файли названо поіменно: сусідній `bot.db.pre-v22` не чіпається.
  Відсутній `-wal`/`-shm` — рядок `does not exist; it will inherit from the directory's default ACL`,
  не помилка; зниклий між пошуком і `setfacl` — `gone before its ACL was set`, теж не помилка;
- потім читає результат `getfacl -cp`, знову шукаючи `-wal`/`-shm` (той, що з'явився тим часом, теж
  перевіряється; той, що зник посеред перевірки, — `gone during the read-back`): у теки є
  `default:user:wbb-data-agent:rw-`, у кожного наявного файла — `user:wbb-data-agent:rw-` і маска, що
  пропускає щонайменше `rw-` (`mask::rw-` або `mask::rwx`), а для теки ще раз усе з пункту про
  відмову вище. Розбіжність — `FAIL grant: <шлях> …`, код 1, до `daemon-reload`;
- `getfacl`, що впав на шляху, який існує, — `ERROR`, код 1: непрочитаний ACL ніколи не вважається
  ACL без записів. Помилка до першої зміни закінчується `The grant was not made.`; після неї (типовий
  запис теки вже міг стати) — `ACLs may already have been changed …; re-running the installer
  completes the grant or reports what blocks it.`;
- коли все вже так — `grant: already in place` і жодного `setfacl`;
- запущений юніт перезапускається завжди (`ReadWritePaths=` і нові права бачить тільки новий
  процес; попередній запуск міг змінити їх і впасти до цього кроку; після заміни `bot.db` старий
  процес досі читає файл, який відкрив).

Тека сервісу не стає записною: створити чи видалити файл у ній він не може, і членства в групі бота
не дістає. Права власника бота грант не забирає: збій будь-якого кроку лишає бота як був. `ls -l`
після гранту показує `bot.db` як `-rw-rw-r--+`: середня трійка — це маска ACL, а не право групи
(`group::r--` у `getfacl` не змінилося).

Smoke-тест можна запускати одразу після `deploy.sh` чи `install-data-agent.sh`: вони перезапускають
юніт, процес починає слухати порт приблизно за секунду, тож перевірка `healthz` питає до 21 разу з інтервалом у секунду
(кожна спроба — не довше секунди), перш ніж упасти (05.12.2026 без цього чотири перевірки впали на справному сервісі).

Що перевіряє smoke-тест (по рядку на перевірку: `ok`, `FAIL <назва>: <причина>` або
`skip <назва> (<як увімкнути>)` — `skip` не є ні `ok`, ні `FAIL` і на код виходу не впливає; падіння
однієї перевірки не зупиняє решту): юніт активний (при `FAIL` — підказка `systemctl status
wbb-data-agent` і умова `ConditionPathExists`); рівно один процес data-agent (`pgrep`, будь-який
користувач); env-файл читається від імені сервісу (`sudo -u wbb-data-agent cat`, токен не
друкується), ключ, якого немає, звіт називає відсутнім, а не порожнім; `/healthz`; 401 без токена;
картка агента називає рівно `adjudicate,apply,closeout,decide,run-start,search,snapshot`; `bot-db-grant` — користувач
сервісу читає `bot.db`, **може** писати `bot.db` і кожен наявний `-wal`/`-shm` і **не може** писати
теку (`test -w` ззовні юніта, не запис; збій каже перезапустити `sudo bash
deploy/install-data-agent.sh`); публічна адреса — https і відповідає; зліпок через CLI;
у зліпку є `beers` і немає `checkins`; `replay:links` відтворює більше нуля лінків. З `--with-search`
— один `search` збільшує сьогоднішній `used.search` рівно на 1 (кожне число з файлу бюджету спершу
перевіряється як десяткове, інакше `budget file is not in the expected shape`); з `--with-hydrate` —
`hydrate` знайденого bid; з `--issue` — `closeout` і порожня сторінка `adjudicate`, яка не змінює файл
бюджету, і `apply-writable`: її `applyWritable` дорівнює `true` (§5.2) — це погляд самого сервісу
зсередини простору імен юніта; `false` — `FAIL` з порадою `sudo bash deploy/install-data-agent.sh`; і
`decide-refuses-unmerged`: `decide --id 1970-01-01-pin-1` (рішення, якого на `main` бути не може)
мусить вийти з кодом 23 і `{"refused":"decision_not_merged"}` — це доводить, що сервіс зсередини юніта
дістає GitHub (два запити з ліміту 60 на годину IP хоста, без Untappd, без запису); код 27 — `FAIL`:
GitHub із сервісу недоступний або годинний ліміт вичерпано. Тимчасові файли лишаються в теці, яку він називає наприкінці; він нічого не видаляє, не
запускає й не зупиняє юнітів і не друкує токен.
Якщо користувача `wbb-data-agent` немає, скрипт друкує в stderr `cannot run: user wbb-data-agent does not
exist — run deploy/install-data-agent.sh first` і виходить з кодом 2. Якщо `sudo -n -u wbb-data-agent true` просить пароль, а stdin не термінал, скрипт друкує в stderr один
рядок `cannot run: … run it in a terminal` і виходить з кодом 2 без жодного `FAIL`. Якщо в чекауті немає
`node_modules/@a2a-js/sdk`, перевірка `snapshot` звітує `FAIL snapshot: the checkout has no dependencies
installed — run npm ci`, а не «службу не видно».

Старт data-agent при зупиненому боті smoke-тест не пробує (він не зупиняє бота) — лише друкує команди
для вікна обслуговування; див. «Перевірити на хості» в §9.

**Необов'язкова перевірка у вікно обслуговування** — рекомендовано один раз до стадії 2. Smoke-тест
друкує її так:

```
not checked here (it would need the bot stopped): the data-agent starting while the bot is stopped.
  In a maintenance window: sudo systemctl stop warsaw-beer-bot; sudo systemctl restart wbb-data-agent;
  systemctl is-active wbb-data-agent; curl -s http://127.0.0.1:<DATA_AGENT_PORT>/healthz; sudo systemctl start warsaw-beer-bot
```

Очікувано: `active` і `{"ok":true,"revision":…,"uptimeSeconds":…}` при зупиненому боті; потім бот запускається знову.

Токен ніде, крім env-файлу й network secret, не живе: не комітити, не вставляти в чат чи issue.

## 3. Конфігурація

Env-файл: `/etc/wbb-data-agent/data-agent.env`, власник `wbb-data-agent:wbb-data-agent`, режим 600;
тека `/etc/wbb-data-agent` — root, 0755. Зразок з коментарями: `deploy/data-agent.env.example`.
Схема — `src/data-agent/env.ts`; помилка в будь-якому ключі — сервіс не стартує: оточення
розбирається на верхньому рівні модуля ще до появи логера, тож у журналі — неперехоплений `ZodError`,
що називає ключ (значення не друкується), і код 1. Після зміни файлу: `sudo systemctl restart wbb-data-agent`.

| Ключ | Типово | Межі | Що означає |
|---|---|---|---|
| `DATA_AGENT_TOKEN` | — (обов'язковий) | ≥ 32 символи | Bearer, який шле кожен викликач; порівнюється за сталий час |
| `DATA_AGENT_PORT` | `3100` | ціле 1…65535 | порт на `127.0.0.1`; на нього вказує хостнейм тунелю |
| `DATA_AGENT_PUBLIC_URL` | — (обов'язковий) | http(s)-origin: без логіна й пароля, шляху, запиту, фрагмента й `/` у кінці (картка публікує його без автентифікації) | https-origin тунелю. **Це і є адреса для клієнтів (`DATA_AGENT_URL`)**: картка агента оголошує її, а клієнт шле токен лише на origin із `DATA_AGENT_URL`, лише по https або по http на loopback, і відмовляє до запиту, якщо адреса з картки чи артефакта веде на інший origin. Клієнт, налаштований на `http://127.0.0.1:3100`, на кроці транспорту отримає відмову, бо картка вказує на публічний origin |
| `DATA_AGENT_STATE_DIR` | `/var/lib/wbb-data-agent` | непорожній рядок | тека стану (§8); збігається зі `StateDirectory` юніта — міняти лише разом із юнітом |
| `DATABASE_PATH` | — (обов'язковий) | непорожній рядок | `bot.db`; відкривається лише на читання. На хості — `/var/lib/warsaw-beer-bot/bot.db` |
| `LOG_LEVEL` | `info` | `trace`/`debug`/`info`/`warn`/`error` | рівень pino |
| `WEBSHARE_PROXY` | не задано | — | проксі для повторної спроби на 401/403; без нього така відповідь не повторюється |
| `UNTAPPD_ALGOLIA_APP_ID` | не задано (тоді вбудоване `ALGOLIA_DEFAULTS`) | — | ті самі значення, що в `/etc/warsaw-beer-bot/.env` |
| `UNTAPPD_ALGOLIA_SEARCH_KEY` | не задано (тоді вбудоване `ALGOLIA_DEFAULTS`) | — | те саме |
| `DATA_AGENT_SEARCH_DAILY_LIMIT` | `300` | ціле 1…5000 | gate-викликів за добу UTC, резерв `adjudicate` включно |
| `DATA_AGENT_SEARCH_PAUSE_MS` | `500` | ціле 0…10000 | найменша пауза між кінцем одного gate-виклику й початком наступного, мс |
| `DATA_AGENT_ADJUDICATE_RESERVE` | `90` | ціле ≥ 0, **строго менше** за денний ліміт | останні слоти доби, які може взяти лише `adjudicate` |
| `DATA_AGENT_ADJUDICATE_CALLS_PER_ROW` | `8` | ціле 1…50 | скільки gate-викликів `adjudicate` закладає на один рядок наперед (виміряно 2–8) |
| `DATA_AGENT_SNAPSHOT_REUSE_SECONDS` | `300` | ціле 0…3600 | зліпок, молодший за це, віддається повторно замість нової побудови; `0` — завжди будувати |

Правило резерву: `DATA_AGENT_ADJUDICATE_RESERVE < DATA_AGENT_SEARCH_DAILY_LIMIT`, інакше сервіс не
стартує — класові `search` має лишитися хоч один слот. Отже, денний ліміт ≤ 90 потребує явно
заданого меншого резерву: з типовим резервом 90 такий ліміт відхиляється.

## 4. Бюджет пошуку

**Одиниця** — gate-виклик за добу UTC. Кожен gate-виклик — до двох HTTP-запитів до Algolia:
спершу напряму, а на 401/403 — повтор через `WEBSHARE_PROXY` (успадковано від клієнта бота;
оновлення ключів, як і в `npm run adjudicate`, немає — протухлий ключ дає провал, а не нові
запити). Отже, **перша спроба завжди йде з IP сервера**, і лише блок переводить її на проксі.
Кожен HTTP-запит має дедлайн 15 с (`UPSTREAM_TIMEOUT_MS`), заголовки й тіло разом.

**Порядок перевірок** на кожен gate-виклик (одна послідовна черга для обох класів і обох
операцій): спільний запобіжник Untappd бота (`untappd_circuit_open_until`, лише читання) →
власний запобіжник сервісу (3 провали поспіль → 15 хв відмов) → чи є слот у класу (без
списання) → пауза `DATA_AGENT_SEARCH_PAUSE_MS` після попереднього виклику → спільний запобіжник
ще раз → списання слоту (запис у файл **до** запиту) → запит. Відмова запобіжника — `circuit_open`,
нестача слотів — `budget_exhausted`.

**Класи й резерв.** Денна стеля одна (ризик блоку — на IP, не на викликача):

- `adjudicate` може витратити всю добу: залишок = ліміт − усе витрачене.
- `search` не може взяти останні `DATA_AGENT_ADJUDICATE_RESERVE` слотів:
  залишок = min(ліміт − резерв − витрачене `search`, ліміт − усе витрачене).

Лічильник — `search-budget.json` у теці стану; рестарт його не обнуляє. Пошкоджений файл або
файл, датований майбутнім днем, читається як вичерпаний бюджет для обох класів до наступної доби
(у журналі `data-agent: search budget file is corrupt|future-dated, today's searches are refused`).

**Хто що витрачає.**

| Операція | Клас | Скільки |
|---|---|---|
| `search`, `hydrate` | `search` | 1 слот на виклик |
| `replay:issue` | `search` (через skill `search`) | 2 канарки + до `--calls-per-row` (типово 8) на рядок |
| `adjudicate` | `adjudicate` | 2 канарки + до `DATA_AGENT_ADJUDICATE_CALLS_PER_ROW` на рядок |
| `adjudicate` на порожній сторінці | — | нічого (відповідь до перевірки бюджету) |
| `snapshot`, `closeout` | — | нічого |

**Як `adjudicate` себе розмірює.** Наперед: рядків не більше за
⌊(залишок `adjudicate` − 2) / K⌋, де K = `DATA_AGENT_ADJUDICATE_CALLS_PER_ROW`; якщо це менше
одного — відмова `budget_exhausted` без жодного виклику. Перед кожним рядком: далі лише якщо
лишається ≥ K + 1 (рядок і закривна канарка). Посеред рядка: поки лишається ≤ 1 слот, пошук рядка
відмовляється ще до gate — останній слот належить закривній канарці. Рядок, під час якого gate
(або цей запобіжник) відмовив, у файл не йде, і курсор лишається перед ним.

`replay:issue` на боці клієнта **наперед себе не розмірює**: він тримає лише правила перед рядком
(≥ K + 1) і посеред рядка (≤ 1 — відмова до сервера), за `budgetRemaining.search` з останньої
відповіді (K = `--calls-per-row`, типово 8). Тому перед запуском викликач сам переконується, що
`search` ≥ K + 2; інакше прогін витратить дві канарки й не доведе нічого (`probed: 0`).

**Найгірші числа за типових значень:** 300 gate-викликів на добу ≤ 600 HTTP-запитів; клас
`search` ≤ 210; `adjudicate` гарантовано ≥ 90, до 300, якщо `search` нічого не взяв. Одна сторінка
`adjudicate` на повній добі — до ⌊298/8⌋ = 37 рядків, лише на резерві — ⌊88/8⌋ = 11. Пара
`replay:issue` (main і гілка) — 2 × (2 + рядки × 8): до 20 для issue з одного рядка, до 260 для
шістнадцяти рядків, тобто більше за добовий клас `search`.

## 5. Контракт для викликача

### 5.1 Як викликати

```bash
export DATA_AGENT_URL=<DATA_AGENT_PUBLIC_URL>   # той самий origin, що в env-файлі сервісу
read -rs DATA_AGENT_TOKEN && export DATA_AGENT_TOKEN   # лише на хості; у хмарі токен підставляє проксі
npm run -s data-agent -- <команда> …
```

`read -rs` читає токен без відлуння й без запису в історію shell (`export DATA_AGENT_TOKEN=<токен>`
лишив би його в історії).

- `-s` обов'язковий: без нього npm друкує свої рядки в stdout.
- npm-скрипти `data-agent` і `replay:*` самі задають `NODE_USE_ENV_PROXY=1`: у хмарному середовищі
  зовнішні хости досяжні лише через його проксі, а `fetch` у Node без цієї змінної проксі з оточення не
  бере (зміряно 02.12: `getaddrinfo ENOTFOUND`). На хості без змінних проксі це нічого не міняє.
  Виклик `tsx scripts/…` напряму, повз npm-скрипт, у хмарі не працює.
- **Stdout — рівно один рядок JSON або нічого.** Діагностика — лише в stderr.
- Без `DATA_AGENT_TOKEN` клієнт шле заглушку (`proxy-injected`): у хмарі справжній заголовок
  ставить проксі середовища.
- Кожна команда чекає на задачу до 15 хв (опитування раз на 3 с), далі — помилка (код 1). Сервер
  при цьому продовжує роботу (§9).

### 5.2 Команди й відповіді

| Команда | Stdout при коді 0 |
|---|---|
| `npm run -s data-agent -- snapshot --out <file>` | `{"bytes":…,"sha256":"…","fileSha256":"…","schemaVersion":…,"reused":…,"builtAt":"…"}` (`reused` і `builtAt` — лише коли сервер їх надіслав) |
| `npm run -s data-agent -- search --query <text>` | `{"results":[…],"budgetRemaining":{"search":…,"adjudicate":…}}` |
| `npm run -s data-agent -- hydrate --bids <n,n,...>` | `{"beers":[[bid, beer \| null], …],"budgetRemaining":{…}}` |
| `npm run -s data-agent -- adjudicate --issue <n> [--limit <n>] [--after-beer-id <n>]` | відповідь `adjudicate` (нижче) |
| `npm run -s data-agent -- closeout --issue <n>` | `{"issueNumber":…,"rows":[{"beerId":…,"state":"rescued"\|"inactive"\|"blocked","reason":"…"}],"repairs":[{"orphanBeerId":…,"targetBid":…}],"ready":…,"codeRevision":…}` |
| `npm run -s data-agent -- apply --verdict <verdictId>` | відповідь `apply` (нижче) |
| `npm run -s data-agent -- decide --id <decisionId>` | відповідь `decide` (нижче) |
| `npm run -s data-agent -- run-start --agent <claude\|agy>` | `{"runId":…,"agent":"claude"\|"agy","startedAt":"<ISO, годинник сервісу>"}` — один рядок `agent_runs`; повторний виклик пише ще один |
| `npm run -s data-agent -- deployed --contains <commit>` | `{"revision":"<sha>"\|null,"contains":true\|false\|null,"settled":true\|false\|null,"uptimeSeconds":<ціле>\|null}` — усі чотири ключі завжди, у цьому порядку; код виходу несе відповідь (§5.3) |
| `npm run -s data-agent -- deployed --same-code <commit>` | `{"revision":"<sha>"\|null,"sameCode":true\|false\|null,"settled":true\|false\|null,"uptimeSeconds":<ціле>\|null,"shipping":[<шлях>…]\|null}`, плюс `"shippingTruncated":true`, коли шляхів більше за 20; код виходу несе відповідь (§5.3) |

Подробиці:

- **`snapshot`.** Клієнт завантажує gzip, звіряє `sha256` **до** запису, розпаковує й атомарно
  пише `--out`. `bytes` — розмір розпакованого файлу; `sha256` — хеш **завантаженого gzip**;
  `fileSha256` — хеш **записаного у `--out`** розпакованого файлу. Саме `fileSha256` кожен файл
  реплею називає `snapshotSha256`: за ним доказ прив'язується до цього зліпка. `reused: true` — сервер віддав зліпок,
  зібраний раніше; `builtAt` — коли дані прочитано з прод-БД (за ним видно вік). Примусово
  свіжого зліпка немає свідомо: молодший за `DATA_AGENT_SNAPSHOT_REUSE_SECONDS` (типово 300 с)
  повертається той самий. Потрібні дані, новіші за `builtAt`, — дочекайся кінця вікна.
- **`search`.** Запит обрізається з країв, 1…200 символів. Порожній `results` — не висновок про
  відсутність пива (§5.4).
- **`hydrate`.** 1…50 різних додатних bid. Пари, а не об'єкт: bid **відсутній** у `beers` —
  надійного запису немає; bid із `null` — такого bid немає.
- **`closeout`.** Звіт `inspectOrphanIssue` без змін: стан кожного рядка й `ready`, плюс `codeRevision`
  (як в `adjudicate`). Лише читає, GitHub не викликає.
- **`apply --verdict <verdictId>`.** Застосовує файл вердиктів, який видав `adjudicate` цього
  сервера, за одним лише `verdictId` (непорожній; іншого прапорця немає: ні файлу, ні рядків, ні
  номера issue, ні `force`). Рядки пише наявний `applyVerdicts` однією транзакцією з усіма його
  звірками з поточним рядком. До відкриття БД на запис сервіс відмовляє, якщо id не його, файл
  старший за 4 години чи з майбутнього, або ревізія коду у файлі не збігається з ревізією сервісу
  (§5.3). Відповідь:

  ```json
  {"verdictId":"<uuid>","issue":0,"probedAt":"<ISO>","appliedAt":"<ISO>",
   "marked":0,"alreadyMarked":0,"rescuedMarked":0,"rescuedAlreadyMarked":0,
   "skipped":[{"beerId":0,"reason":"…"}],
   "tally":{"rescued":0,"unrescued":0,"inconclusive":0,"already_marked":0},"codeRevision":"<sha>"}
  ```

  `appliedAt` — час, записаний у маркери. `marked` — скільки рядків дістали маркер `unrescued`,
  `alreadyMarked` — скільки його вже мали; `rescuedMarked` і `rescuedAlreadyMarked` — те саме для
  вердиктів `rescued`. Записаний `rescued` сам рядка не лінкує (`rescued_bid` для лінкування не
  використовується): він лише дає `closeout` рахувати рядок `rescued` («current positive replay»), а
  після закриття issue бот (`unlock-fixed-orphans`, раз на добу) ре-армить лише рядки з таким
  чинним записом, і далі рядок іде у звичайний лукап крона, який може його злінкувати, а може й не
  знайти пиво.
  `tally` — підсумок самого файлу, як у відповіді `adjudicate`: вердикти `inconclusive` і
  `already_marked` `apply` не пише ніколи, тож вони не входять у жоден лічильник вище. Для кожного
  файлу `tally.rescued` = `rescuedMarked` + `rescuedAlreadyMarked` + пропущені `rescued`, так само для
  `unrescued`; `tally.inconclusive` і `tally.already_marked` — рядки, яким `apply` нічого не дав за
  побудовою (`tally.already_marked` у нових файлах завжди 0: з #1087 проба пробує позначені рядки).
  Код 0 без цих чисел — не «застосовано»: рахуй за ними.
  `skipped` — рядки, яких не записано, бо між пробою й застосуванням щось зрушило; кожен названо
  причиною `skipped.reason`: `missing` — рядка вже немає; `not_orphan` — рядок уже злінковано з
  Untappd; `retired` — рядок вилучено з пулу; `issue_moved` — рядок перетріажено на інше issue;
  `input_changed` — `brewery`/`name` (для `rescued` ще й `abv`) змінилися після проби;
  `lookup_moved` — після проби рядок дістав нове свідчення: лукап (змінились лічильник чи час),
  ре-арм, зміна лічильника невдач або вже стоїть маркер `unrescued` там, де вердикт `rescued`. Пропущений рядок лишається в пулі з власним бекофом; перепробуй його
  `adjudicate`.
- **`decide --id <decisionId>`.** Виконує рішення, яке людина погодила мерджем PR з файлом
  `decisions/<decisionId>.json`: пін (дизайн: `docs/superpowers/specs/2026-12/2026-12-05-agent-decisions-pin-design.md`)
  перемап рядків (`docs/superpowers/specs/2026-12/2026-12-08-agent-decisions-remap-design.md`, нижче) чи
  звільнення рядків з issue (`docs/superpowers/specs/2026-12/2026-12-26-weekly-decisions-design.md`, нижче).
  Від викликача — лише id: `<YYYY-MM-DD>-pin-<beer_id>`, `<YYYY-MM-DD>-remap-<from>-<to>` чи `<YYYY-MM-DD>-release-<from>`, рівно за
  шаблоном `^[0-9]{4}-[0-9]{2}-[0-9]{2}-(pin-[0-9]+|remap-(0|[1-9][0-9]*)-[1-9][0-9]*|release-(0|[1-9][0-9]*))$` (інакше клієнт відповідає
  кодом 2 і нічого не надсилає; іншого прапорця немає). Кроки 1–2 спільні; кроки 3–5 нижче — для піна. Зміст рішення сервіс бере з GitHub сам. Порядок, кожна відмова — без
  запису:
  1. **Згода** — публічний API GitHub без токена (таймаут 10 с, лише `GET`, лише цей репозиторій),
     усе за одним sha: голова `main` через `git/ref/heads/main` (відповідь мусить бути
     `refs/heads/main` → коміт); файл за цим sha (404 з `message` рівно `Not Found`, не файл, симлінк,
     кодування не `base64` — `decision_not_merged`; будь-який інший 404, напр. `No commit found for the
     ref …` від репліки, що відстає, — `github_unavailable`); останній коміт файла до цього sha; PR цього коміту
     (`commits/<sha>/pulls?per_page=100`): хоч один змерджений у `main` має бути (жодного —
     `github_unavailable`, а не кінцева відмова: GitHub показує зв'язок коміт → PR трохи пізніше за
     мердж, і кінцева відповідь змарнувала б справжню згоду; файл, що потрапив на `main` без PR, так і
     лишається «ще не виконано», межа — ліміт прогонів агента), і **кожен**
     змерджений у `main` міняв лише `decisions/` і містить цей файл, а в найновішого з них запис
     файла в дифі не `removed` і його blob `sha` дорівнює `sha` файла за головою — тобто вміст той,
     який поставив саме фінальний диф PR, а не проміжний коміт (інакше, а також на рівно 100
     PR чи рівно 100 файлах PR — `decision_not_merged`). Мережа, 403/429/5xx, відповідь не тієї
     форми — `github_unavailable`. Хто змерджив, не перевіряється (§9).
  2. **Схема** — та сама сувора схема, що в CI (`decisions:lint`), `id` у файлі = `<decisionId>`;
     інакше `decision_invalid`. Поле `issue` — довідкове: сервіс його не звіряє й не використовує;
     дата в `id` — частина імені, а не перевірена дата.
  3. **Стан БД** (хендл читання): спершу — чи шлях БД досі веде на файл, який сервіс відкрив на
     старті (інакше `db_not_writable` ще до будь-якої відповіді про стан: хендл читання бачив би старий
     файл). Злиття (`outcome.kind = merged`) з порожнім `links` —
     `pin_would_not_hold`, ще до решти (пін-злиття без лінків кранів не тримається). Далі рядок
     `beer.id` з тими самими броварнею, назвою й ABV, без іншого Untappd id (`untappd_id` — `NULL` або
     bid цілі: людина погодила «сирота → ціль», а не заміну іншого пива); чинної диспозиції
     «неактивна сирота» немає. Рішення
     вже виконане (`set`: bid на рядку з джерелом `curated` і кожна пара файла веде на рядок
     закріпленою — написання, яке матчер приєднав пізніше незакріпленим, цього не скасовує; `merged`: рядка
     вже немає, bid у запису `canonicalId`, кожна пара веде на нього закріпленою) — відповідь
     `already_applied` без запису й без виклику Untappd. Далі множина пар `(ontapRef, breweryRef)` у
     `match_links` рядка дорівнює `links` файла. Власник bid — ніхто (`set`) чи запис
     `canonicalId` (`merged`). Будь-яка розбіжність — `decision_stale`.
  4. **Ціль в Untappd** — `hydrate` bid цілі через gate, один слот класу `search` (наявні
     `budget_exhausted`/`circuit_open`). Untappd не дав запису (bid немає або запис ненадійний) чи
     дав запис із порожньою броварнею чи назвою — `target_unavailable`; броварня чи назва після нормалізації (регістр, діакритика, пунктуація) не
     ті — `decision_stale`.
  5. **Запис** — як у `apply`: перевірка, що файл БД той самий, до й після відкриття хендла запису
     (інакше `db_not_writable`); одна транзакція `IMMEDIATE`, у якій крок 3 повторюється на
     хендлі запису (бот за час виклику Untappd міг приєднати до рядка нове написання), і лише тоді
     `pinMatch`. Розбіжність тут — `decision_stale`, транзакцію відкочено; рядок уже закріплений за
     bid цілі (той самий пін поставили руками) — `already_applied` з `pin: null`; БД заблокована —
     `busy`, нічого не записано.

  Причина `decision_stale` (яке поле розійшлося) — лише в журналі сервісу, без значень; у відповідь
  іде тільки причина. Що змінилось, викликач бачить у свіжому зліпку. Відповідь:

  ```json
  {"decisionId":"<id>","kind":"pin","result":"applied"|"already_applied",
   "pin":{"kind":"set","beerId":0}|{"kind":"merged","canonicalId":0,"redirected":0}|null,
   "pullRequest":0,"mergeCommit":"<sha>","codeRevision":"<sha>"|null}
  ```

  `pin` — те, що повернув `pinMatch`; `null`, коли нічого не записано (`already_applied`).
  `pullRequest` і `mergeCommit` — найновіший за `merged_at` змерджений PR коміту файла. Повторний
  `decide` того самого id після `applied` відповідає `already_applied`.

  **Перемап** (`kind: "remap"`). Після кроків 1–2 (згода, схема):
  3. **Стан рядків** (хендл читання, одна транзакція): спершу — що файл БД той самий, що на старті
     (інакше `db_not_writable`). Для кожного рядка файла: рядок `enrich_failures` є, а `beers` має ті
     самі броварню й назву. Рядок на `to` — уже перенесено; маркер `unrescued` **чужого** issue на ньому
     (не `NULL` і ≠ `to`) треба зняти (`cleared`), маркер самого `to` лишається. Рядок на `from` — маркер
     (`unrescued_issue`, `unrescued_at`) дорівнює `unrescued` файла, `rescued_issue` ≠ `from` і є клас
     `review_class`. Інакше — `decision_stale`. Усі рядки на `to` і жодного для `cleared` —
     `already_applied` без запису й без запиту до GitHub.
  4. **«Куди»** — `GET issues/<to>` з публічного API GitHub (той самий fetch: без токена, 10 с).
     Мережа, 403/429/5xx, 404 без `message` рівно `Not Found`, відповідь не тієї форми (стан не
     `open`/`closed`, без поля `body`, інший `number`) — `github_unavailable`. 404 `Not Found`/410, PR, не
     `open`, без мітки `orphan-triage`, без блоку `triage-scope` — `decision_stale`.
  5. **Запис** — перевірка файла БД до й після відкриття хендла запису; одна транзакція `IMMEDIATE`, у
     якій крок 3 повторюється на хендлі запису, а рядки на `from`, якими вони є **під замком**,
     звіряються зі скоупом прочитаного тіла issue (`rowSatisfiesScope` з власним `review_class` рядка;
     суперечить — `decision_stale`, усе відкочено; знімок до запиту в GitHub для цього не береться:
     рядок міг тим часом почати відповідати скоупу), далі
     `UPDATE enrich_failures SET issue_number = <to>, unrescued_at = NULL, unrescued_issue = NULL` для
     кожного рядка на `from` і зняття чужого маркера для кожного з `cleared` — кожен рівно один рядок,
     інакше все відкочено. `review_class` не пишеться. Untappd не викликається.

  ```json
  {"decisionId":"<id>","kind":"remap","result":"applied"|"already_applied","from":0,"to":0,
   "moved":[0],"cleared":[0],"pullRequest":0,"mergeCommit":"<sha>","codeRevision":"<sha>"|null}
  ```

  `moved` — рядки, перенесені цим викликом; `cleared` — рядки, що вже були на `to`, з яких цей виклик
  зняв маркер чужого issue. `pin_would_not_hold` і `target_unavailable` перемап не дає. Поле
  `decision_stale` у журналі сервісу для перемапу — `rows.<…>` чи `to.<…>`.

  `from` = `0` — перемап «із нізвідки»: рядок до зміни не має issue (`issue_number IS NULL`) і має клас
  `matcher_bug` чи `parser_bug`; решта правил та сама.

  **Звільнення** (`kind: "release"`). Після кроків 1–2 ані Untappd, ані issue в GitHub не читаються:
  3. **Стан рядків** (хендл читання, одна транзакція; спершу — що файл БД той самий). Рядок до зміни:
     `issue_number` = `from` (`NULL` для `0`), ті самі броварня, назва, `review_class` і маркер `unrescued`,
     `outcome` = `not_found`, `retired_at` і `untappd_id` порожні, чинного доказу порятунку немає (застарілий не
     заважає). Рядок із `decision_id` = `<id>` — уже звільнено. Для `to: "retry"` рядок уже виконано, коли
     `beers.rearm_count` більший за `rearmCount` файла або запису провалу вже немає. Будь-що інше —
     `decision_stale`. Усі рядки виконано — `already_applied` без запису.
  4. **Запис** — перевірка файла БД, одна транзакція `IMMEDIATE`, крок 3 знову на хендлі запису; усе або нічого.
     `not_on_untappd` («ні») і `keep` («відкласти»): `issue_number = NULL`, маркер знято, клас —
     `not_on_untappd` або попередній, `review_note` = `рішення <id>: ні|відкладено | <попередня нотатка>`,
     `reviewed_at` = зараз, `decision_id` = `<id>`; лічильник лукапів не чіпається. `retry` (лише `from` = `0`) —
     `rearmLookup` і очищення `decision_id`.

  ```json
  {"decisionId":"<id>","kind":"release","result":"applied"|"already_applied","from":0,
   "released":[0],"pullRequest":0,"mergeCommit":"<sha>","codeRevision":"<sha>"|null}
  ```

  `released` — рядки, які змінив цей виклик. `pin_would_not_hold` і `target_unavailable` звільнення не дає.
- **`deployed --contains <commit>`.** Чи містить код, що зараз працює на сервері, коміт `<commit>`
  (повний 40-значний hex у нижньому регістрі, як `merge_commit_sha` з GitHub API; скорочення, ім'я гілки
  чи опція до `git` не потрапляють: інакше код виходу 2). Читає публічний `/healthz` (токен не
  потрібен і не надсилається; відповідь без `ok: true` — це код 21 з рядком `/healthz did not answer ok:true`) і питає
  локальний `git --no-replace-objects merge-base --is-ancestor <commit> <revision>` (кожен виклик `git` має
  ліміт 60 с; вичерпаний — код 21 з рядком `git timed out after 60 s`). Перед цим, після перевірки
  на неглибокий клон, — той самий виклик проти `origin/main`: коміт, якого там немає, — код 21 з рядком
  `data-agent: <commit> is not on origin/main — pass the merge commit of the fix (merge_commit_sha), not the
  branch head; or origin/main is stale: git fetch origin main`, незалежно від того, чи є він у сервісі (голова гілки після rebase-мерджу інакше читалася б
  як «не задеплоєно», код 20, назавжди); невідомий `origin/main` чи відсутній коміт — теж 21, з рядком
  `data-agent: git could not compare <commit> with origin/main (exit <n>) — run git fetch origin main (and
  make sure the commit is fetched)`.
  Відповідь у stdout — один рядок `{"revision":…,"contains":…,"settled":…,"uptimeSeconds":…}`, а код
  виходу різнить чотири випадки (§5.3). «Устоявся» (`settled`) — це коли код містить коміт **і**
  процес data-agent працює щонайменше 1200 с (`SETTLE_SECONDS`): автодеплой ще 600 с (`WINDOW_S`) може
  відкотити код і базу. Рішення про відкат падає щонайпізніше через ~603 с після старту data-agent
  (`WINDOW_S` + 3 с на перевірку здоров'я); відкат перезапускає data-agent зазвичай ще через ~20 с і
  щонайбільше за ~170 с, навіть якщо вичерпаються таймаути зупинки всіх юнітів (журнал хоста,
  2026-12-01), тож 1200 с лишають запас; його можна вичерпати, лише якщо `npm ci`/`tsc` старого коміту
  зависне довше ~7 хвилин. Час рахує сервер монотонним годинником від створення HTTP-застосунку (після
  відкриття бази, а не від запуску процесу; `uptimeSeconds` у `/healthz`); годинник клієнта не бере участі. Код 22 друкує в stderr `data-agent: the fix is deployed but not settled —
  wait <1200−N> s (a failed deploy is rolled back within this window)`. Якщо `/healthz` не дає цілого
  `uptimeSeconds` ≥ 0 (старіший сервіс, дробове чи від'ємне), а код містить коміт, — 21, `settled: null`,
  а stderr каже `data-agent: the fix is deployed, but /healthz gives no usable uptimeSeconds (<значення>)
  — the service is older than this check or broken`.
  «Не доведено» (21) — це будь-яка нездатність знати: сервіс не назвав ревізії, клон неглибокий,
  `git` не може порівняти (коміту чи ревізії немає локально, `git` не встановлено), коміт не на `origin/main`. Збій `git` ніколи не
  читається як «ні». Для сервісу без ревізії stderr каже `data-agent: the service names no code revision (an older service,
  a deploy from a dirty tree, or a failed REVISION write)`, для неглибокого клона `data-agent: shallow
  clone — run git fetch --unshallow`, для відсутнього `git` `data-agent: git could not be started — is
  git installed?`, для збою `git rev-parse` `data-agent: git rev-parse failed (exit <n>) — is this a git
  checkout?`, для невдалого порівняння — `data-agent: git could not compare <commit> with <revision>
  (exit <n>) — is the commit fetched?`. Недоступний `/healthz` — звичайний код 1.
- **`deployed --same-code <commit>`.** Чи виконує сервіс той самий код, що коміт `<commit>` (`M`), хоч
  його ревізія `R` може бути іншою: мердж спеки чи файла рішення не деплоїться, тож `R` часто старіший
  за `main`. Та сама перевірка входу й та сама преамбула, що в `--contains` (`/healthz`, ревізія,
  неглибокий клон, `M` на `origin/main` — з тими самими повідомленнями й кодом 21). Далі: `R` = `M` —
  той самий код; інакше `R` і `M` мусять лежати на одній лінії історії (`merge-base --is-ancestor` в
  один бік чи в другий; обидва «ні» — код 20, `shipping: null`), а `git -c core.quotePath=false diff
  --no-renames --no-relative --ignore-submodules=none --name-only R M --` (шлях, який git усе одно бере
  в лапки, — 21) проходить через предикат merge-deploy `deploy/ships.sh`
  коміту `M` двічі — з `deploy/rsync-filter` коміту `M` і коміту `R`, як класифікує merge-deploy; усе
  взято з git-об'єктів (`git show <коміт>:…`), не з робочого дерева, у приватну тимчасову теку, яку
  клієнт після виклику прибирає. `SHIP` хоч під одним фільтром — код 20 зі шляхами в `shipping`; будь-який
  збій `git` чи предиката (зокрема тимчасових файлів), вичерпання 60 с, рядок, якого предикат не друкує, або відповідь не про ті самі
  шляхи в тому самому порядку (guard I2 merge-deploy) — 21 (ніколи «той самий»). Лише на тому самому коді — settle, як у `--contains`: 22 до 1200 с, 21 без
  придатного `uptimeSeconds`, 0 після. Доводить: коди `R` і `M` різняться лише файлами, яких
  `deploy.sh` на хост не синхронізує. Не доводить нічого понад це: що на хості виконується саме те, що
  проходить фільтр, — та сама підстава, на якій merge-deploy вирішує «деплоїти нічого»; хибна вона —
  помиляються обидва. Для закриття issue, яке чинить фікс, лишається `--contains`.
- **`adjudicate`.** Жива проба рядків issue **задеплоєним** кодом з канаркою з обох боків; файл
  вердиктів лишається на сервері, викликач отримує лише id і підсумок:

  ```json
  {"verdictId":"<uuid>|null","issue":0,"probedAt":"<ISO>|null",
   "tally":{"rescued":0,"unrescued":0,"inconclusive":0,"already_marked":0},
   "summary":"…","rowsTotal":0,"probed":0,"rowsRemaining":0,"nextAfterBeerId":null,
   "budgetRemaining":{"search":0,"adjudicate":0},"codeRevision":"<sha>|null","callsPerRow":0,
   "applyWritable":true}
  ```

  `applyWritable` — чи міг би `apply` писати в `bot.db` у момент цієї відповіді, за словами самої
  файлової системи: файл БД доступний на запис цьому процесові (`access(W_OK)`), а кожен із
  `<db>-wal` і `<db>-shm` або існує й доступний на запис, або не існує, а тека доступна на запис.
  Перевіряється при кожній відповіді, усередині простору імен юніта (тобто з урахуванням
  `ReadWritePaths=` і ACL), без відкриття БД. Його несуть усі три гілки, тож безкоштовна порожня сторінка
  (`--after-beer-id` за останнім рядком) доводить права на хості без жодного вердикту. `true` не
  обіцяє запису (БД може бути заблокована, код 11); `false` означає, що `apply` відмовить
  `db_not_writable`. Те саме значення сервіс пише один раз при старті рядком журналу
  `data-agent: apply write access`.

  `callsPerRow` — скільки викликів gate сервіс закладає на один рядок (`DATA_AGENT_ADJUDICATE_CALLS_PER_ROW`,
  це K з §4); його несуть усі три гілки відповіді (збережений прогін, порожня сторінка, прогін без жодного
  пробуваного рядка). Розмір прогону рахуй із цього числа, а не з типового.

  `codeRevision` — sha коміту, з якого `deploy.sh` зібрав `dist/` сервісу, що виконав цей виклик, або
  `null`, якщо сервіс його не знає (§8). Його ж несе відповідь `closeout`.

  `rowsTotal` — рядків після курсора на початку; `probed` — рядків у збереженому файлі
  (рядок з маркером `unrescued` пробується як усі, #1087);
  `rowsRemaining` — рядків після останнього обробленого, пораховано після прогону тим самим
  фільтром; `nextAfterBeerId` — `null` **тоді й лише тоді**, коли `rowsRemaining` = 0, інакше —
  курсор для наступного виклику. `--limit` клієнт приймає будь-який додатний, сервер — не більше
  200 (інакше `invalid_input`). Порожня сторінка (`rowsTotal` 0) — `verdictId: null`, нуль витрат.

### 5.3 Коди виходу

| Код | Stdout | Значення |
|---|---|---|
| 0 | відповідь | виконано |
| 1 | нічого | недоступний сервіс чи тунель, дедлайн 15 хв, задача невідома (рестарт сервісу або витіснення), `skill failed: <id>`, `unknown skill`, невірна контрольна сума зліпка |
| 2 | нічого | неправильний виклик (причина першим рядком stderr, далі usage) або не задано `DATA_AGENT_URL` |
| 10 | `{"refused":"invalid_input"}` | сервер не прийняв форму входу (розбіжність версій клієнта й сервера або `--limit` > 200) |
| 11 | `{"refused":"busy"}` | той самий skill уже працює (одночасно: `snapshot` 1, `adjudicate` 1, `apply` 1, `decide` 1, `run-start` 2, `search` 4, `closeout` 4); для `apply`, `decide` і `run-start` ще й `bot.db` у цю мить заблоковано записом бота — нічого не записано; для `apply` відмова миттєва (у WAL, у якому працює `bot.db`; в іншому режимі журналу його COMMIT може чекати до 1 с), `decide` спершу чекає блокування запису до 1 с (транзакція `IMMEDIATE`, тайм-аут хендла запису), той самий `verdictId`/`decisionId` можна надіслати знову |
| 12 | `{"refused":"circuit_open"}` | спільний запобіжник Untappd бота або власний запобіжник сервісу розімкнений |
| 13 | `{"refused":"budget_exhausted"}` | у класу немає слотів (для `adjudicate` — не вистачає на один рядок і дві канарки) |
| 14 | `{"refused":"canary_failed"}` | канарка `adjudicate` не пройшла: пошук Untappd схоже зламаний; вердиктів немає |
| 15 | `{"refused":"unknown"}` | сервер відмовив з причиною, якої цей клієнт не знає (сервер новіший) |
| 16 | `{"refused":"unknown_verdict"}` | лише `apply`: цей сервер не видавав такого `verdictId` (чужий id або файл уже прибрано) |
| 17 | `{"refused":"stale_verdict"}` | лише `apply`: файл вердиктів старший за 4 години від `probedAt` або з майбутнього |
| 18 | `{"refused":"revision_mismatch"}` | лише `apply`: ревізія коду у файлі не збігається з ревізією сервісу, або одну з них невідомо (сервіс передеплоєно після проби) |
| 19 | `{"refused":"db_not_writable"}` | лише `apply`, `decide` і `run-start`: сервісу не дозволено писати в `bot.db` (права на хості не видано чи зламано) або файл БД замінено після старту сервісу; нічого не записано |
| 20 | `{"revision":"<sha>","contains":false,"settled":null,…}` | лише `deployed`: коміт є на `origin/main`, але працюючий код його **не містить** — фікс ще не задеплоєно; для `--same-code` — `"sameCode":false`: код інший (між `R` і `M` є шлях, що деплоїться, або вони на різних лініях історії) |
| 21 | `{"revision":…,"contains":null\|true,"settled":null,…}` (для `--same-code` — `"sameCode":null\|true`) | лише `deployed`: **не доведено** ні так, ні ні (зокрема коміт не на `origin/main`), або код є, а придатного `uptimeSeconds` нема (див. вище) |
| 22 | `{"revision":"<sha>","contains":true,"settled":false,"uptimeSeconds":<N<1200>}` (для `--same-code` — `"sameCode":true`) | лише `deployed`: фікс задеплоєно (чи код той самий), але ще не устоявся — чекати названі секунди |
| 23 | `{"refused":"decision_not_merged"}` | лише `decide`: файла на `main` немає (чи він не файл, чи понад 1 МБ), або хоч один змерджений у `main` PR його коміту міняв щось поза `decisions/` чи не містить цього файла, або фінальний диф найновішого з них має інший blob файла (чи видаляє його) |
| 24 | `{"refused":"decision_invalid"}` | лише `decide`: файл на `main` не проходить схему або його `id` не той |
| 25 | `{"refused":"decision_stale"}` | лише `decide`: рядок, його написання на кранах, диспозиція, власник bid чи броварня/назва цілі в Untappd уже не такі, як у файлі, або рядок тим часом дістав інший Untappd id; для перемапу — рядок не на `from` чи `to`, інша броварня/назва чи маркер, доказ порятунку під `from`, або `to` не відкрите `orphan-triage` issue, скоупу якого рядки відповідають; нічого не записано |
| 26 | `{"refused":"pin_would_not_hold"}` | лише `decide`: злиття для рядка без лінків кранів — наступний relay відтворив би сироту |
| 27 | `{"refused":"github_unavailable"}` | лише `decide`: GitHub не відповів придатно (мережа, 403/429/5xx — зокрема ліміт 60 запитів на годину, — 404 на читанні файла без `message` `Not Found`, відповідь не тієї форми) або ще не показав жодного змердженого в `main` PR коміту файла (зв'язок коміт → PR з'являється трохи пізніше за мердж; файл, що потрапив на `main` без PR, так і лишається «ще не виконано», межа — ліміт прогонів агента) |
| 28 | `{"refused":"target_unavailable"}` | лише `decide`: Untappd не дав запису bid цілі (немає, ненадійний чи з порожньою броварнею або назвою); слот `search` витрачено, нічого не записано |

### 5.4 Таблиця рішень

Що робить викликач після кожного результату. K — `DATA_AGENT_ADJUDICATE_CALLS_PER_ROW` сервера
(типово 8).

| Результат | Що далі |
|---|---|
| `adjudicate` 0, `rowsRemaining` 0 (`nextAfterBeerId` null) | прохід завершено. Закриття вирішує лише `closeout`: рядки могли приєднатися нижче курсора (§9) |
| `adjudicate` 0, `verdictId` null, `rowsTotal` 0 | пробувати нічого; далі не гортати |
| `adjudicate` 0, `nextAfterBeerId` = N | ще виклик з `--after-beer-id N`, якщо `budgetRemaining.adjudicate` ≥ K + 2; інакше — наступний прогін після 00:00 UTC |
| `adjudicate` 0, `probed` 0, `rowsTotal` > 0 (курсор не зрушив) | зупинка за бюджетом посеред сторінки. Два дні поспіль — `agent:needs-human` |
| `tally.inconclusive` > 0 | для цих рядків вердикту немає; перепробувати пізніше; ніколи не подавати їх як `unrescued` |
| у відповіді бракує поля, яке тут названо | розбіжність версій: не вважати виконаним; зупинитися й повідомити |
| `search` 0, порожній `results` | не висновок про відсутність; для `hydrate`: відсутній bid — немає надійного запису, `null` — такого bid немає |
| закриття issue, яке чинить фікс | спершу `deployed --contains <merge-коміт фіксу>`. 0 → далі `closeout`; 20 → чекати деплою, не закривати; 22 → чекати названий у stderr час і повторити, не закривати; 21 → не закривати; що робити, каже причина в stderr. `<commit> is not on origin/main — pass the merge commit …` і `git could not compare <commit> with origin/main (exit <n>) — run git fetch origin main …` → `git fetch origin main`, переконатися, що аргумент — `merge_commit_sha`, повторити **один** раз, далі коментар; `shallow clone — run git fetch --unshallow` → `git fetch --unshallow origin` і повторити один раз. Решта — залишити коментар (причину друкує stderr: `the service names no code revision …`, `git could not be started — is git installed?`, `git rev-parse failed (exit <n>) — is this a git checkout?`, `git rev-parse --is-shallow-repository answered unexpectedly — cannot compare commits`, `git timed out after 60 s — cannot compare commits`, `/healthz did not answer ok:true`, `git could not compare <commit> with <revision> (exit <n>) — is the commit fetched?` або, коли код уже містить коміт, `the fix is deployed, but /healthz gives no usable uptimeSeconds (<значення>) — the service is older than this check or broken`) |
| `closeout` 0 | закривати issue лише при `ready: true`; після закриття — `closeout` ще раз і опублікувати результат |
| `closeout` 0, `rows: []` і `ready: true` | не закривати: `inspectOrphanIssue` каже «готово» і для порожнього набору рядків. Перевірити номер issue й мітку `orphan-triage`; коментар і `agent:needs-human` |
| `adjudicate` 0, `verdictId` не null | одразу `apply --verdict <verdictId>` (лише id, отриманий у цьому ж прогоні, з `codeRevision`, рівним ревізії з `deployed`). Якщо `apply` недоступний (`applyWritable` не `true`, код 19 чи сервіс без `apply`) — передати людині `verdictId` і `probedAt`: вікно застосування — 4 години від `probedAt` (§7). Що застосовано, видно у відповіді `apply` і в `closeout`: рядок стає `rescued` або `blocked` з причиною `unrescued replay is not a closeout disposition` |
| 2 | виправити виклик; ніколи не повторювати без змін |
| 10 | сервер не прийняв форму (розбіжність версій або `--limit` > 200): виправити, не повторювати. Від `decide` — зупинка: клієнт уже перевірив id за шаблоном, тож це розбіжність версій клієнта й сервера; рішення не виконано й не відхилено |
| 11 | skill зайнятий — можливо, твій власний `adjudicate` після дедлайну клієнта. Чекати ≥ 1 хв, не більше 3 повторів; `adjudicate` — з тим самим курсором, `apply` — з тим самим `verdictId` (від `apply` 11 означає й заблоковану `bot.db`; нічого не записано) |
| 12 | припинити **всю** роботу з Untappd до кінця прогону |
| 13 від `search`/`hydrate` | більше не шукати сьогодні; одна спроба `adjudicate` дозволена (резерв) |
| 13 від `adjudicate` | зупинитися до 00:00 UTC |
| 14 | пошук схоже зламаний: зупинитися, залишити коментар; повториться в наступному прогоні — `agent:needs-human`; ніколи не крутити в циклі |
| 16 | `apply`: id не від цього сервера або файл уже прибрано. Для id, отриманого щойно, це дефект — зупинитися; `adjudicate` заради цього не повторювати (рядок коштує до K викликів) |
| 17 | `apply`: вікно в 4 години вийшло або час проби в майбутньому. Для id, отриманого щойно, це дефект — зупинитися. Згорілий вердикт перепробовують не частіше одного разу на фікс |
| 18 | `apply`: сервіс передеплоєно після проби; цей вердикт не застосовує ніхто. Не повторювати в тому ж прогоні: наступний почне з `deployed --contains <merge-коміт фіксу>` і на 0 пробуватиме ці рядки знову |
| 19 | `apply`: права на запис на хості не видано чи зламано, повтор нічого не дасть; вердикт застосовує людина за §7. `decide`: не відповідь, а «ще не виконано», нічого не записано. Причина — сервісу не дано права писати `bot.db` (відмова на відкритті хендла запису, слот `search` уже витрачено), або файл БД замінено після старту сервісу, напр. відновленням з копії (цю відмову код дає ще до будь-якої відповіді про стан і до Untappd). Повтор у цьому прогоні нічого не дасть; рішення лишається невиконаним, доки людина не запустить знову `sudo bash deploy/install-data-agent.sh` (видає права, перевіряє й перезапускає юніт) |
| `decide` 0, `result` `applied` чи `already_applied` | кінцева відповідь: у коментар issue — `застосовано` з `pin` (пін) чи з `moved`/`cleared` (перемап) / `вже було` |
| 23, 24, 26 від `decide` | кінцева відповідь: коментар issue `не застосовано: <причина>`; це рішення не повторювати |
| 25 від `decide` | кінцева відповідь: прочитати рядок зі свіжого зліпка, у коментар issue `не застосовано: decision_stale` і що змінилось; нове рішення — новий PR, нова згода |
| 27, 28, 12, 13, 11 чи 1 від `decide` | не відповідь, а «ще не виконано»: наступний прогін викликає `decide` знову. 28 вдруге для того самого рішення в пізнішому прогоні — зупинка (`docs/agent/triage-fixer.md` §12) |
| 15 | клієнт старіший за сервер (сервер деплоїться при мерджі, клієнт — з гілки агента): не повторювати; перебазувати гілку на `origin/main`, у цьому прогоні — коментар і кінець. Від `decide` — так само зупинка: рішення не виконано й не відхилено |
| 1 від `apply`, stdout порожній, stderr закінчується на `unknown skill` (`Error: data-agent: apply task ended as TASK_STATE_REJECTED: unknown skill`) | сервер ще без `apply` (старіший за клієнт): повтор нічого не дасть; вердикт застосовує людина за §7 |
| 1 від `decide`, stdout порожній, stderr закінчується на `unknown skill` (`Error: data-agent: decide task ended as TASK_STATE_REJECTED: unknown skill`) | сервер ще без `decide` (старіший за клієнт: змерджений PR з рішенням застав сервіс до деплою, напр. за чужим `[deploy:hold]` чи після відкату): «ще не виконано» — у цьому прогоні не повторювати й окремого коментаря «data-agent недоступний» не писати; наступний прогін викликає `decide` знову, і кожен такий прогін рахується в межу шести прогонів без кінцевої відповіді (`docs/agent/triage-fixer.md` §10а, крок 5): наступний деплой це лікує, бюджету GitHub чи Untappd це не коштує |
| 1 | недоступний, дедлайн, задача невідома, `skill failed`, `unknown skill`: один повтор після паузи (для `adjudicate` — спершу переконатися, що не `busy`); повториться — коментар і кінець прогону. Автоматичного перезапуску немає: бюджет перерваного прогону не повертається |
| `replay:links` 0 | цитувати `counts` і `schemaMismatch` |
| `replay:links` 1 | доказу немає |
| `replay:diff` 0 | цитувати `compared` поруч із `changed`; `nothing was compared` у stderr — доказу немає |
| `replay:diff` 3 | є зміни: усі рядки `changed …`/`only in …` зі stderr — у PR |
| `replay:diff` 1 | доказу немає (різні зліпки, один коміт, не той файл) |
| `replay:issue` 0 | цитувати `counts`, `stoppedBy` і `maxRows`; `no row was probed` у stderr — доказу немає |
| `replay:issue` 10–15 | як для `data-agent` вище; `{"canaryFailed":true}` з кодом 14 — канарка повернула порожньо, вердиктів немає. Відмова на **закривній** канарці (напр. 13) теж відкидає весь прогін: файлу немає, хоча слоти вже витрачено |
| `replay:issue-diff` 0 | цитувати `paired` поруч із `newlyRescued`; `nothing was paired` у stderr — доказу немає. Непорожній `rescueMoved` — `main` і гілка знайшли для рядка **різне** пиво: пояснити в PR. Попередження про 6 годин — повторити обидва прогони ближче в часі або назвати розрив у PR |
| `replay:issue-diff` 1 | доказу немає (різні зліпки, різні issue, один коміт, не той файл) |

### 5.5 Чого сервіс ще не дає

`apply` і `decide` сервіс уже дає (§5.2). `decide` знає два види рішення — пін і перемап рядків;
рішення «зняти пін» немає (`pin-match --unpin` руками). Файли перемапу пише агент triage-fixer у
декомпозиції (`docs/agent/triage-fixer.md`, розділ 10б); перенос, який робить людина, — рецепт
`CLAUDE.md`.

**Ревізія — те, що сервіс сам назвав, а не те, що довели.** `/healthz`, `adjudicate` і `closeout`
називають `revision`/`codeRevision`: sha, який `deploy.sh` записав у `dist/REVISION` після збірки
(§8). Що байти `dist/` справді відповідають цьому sha, не доведено; `dirty` у файлі, відсутній або
зіпсований файл дають `null`. Тому `deployed --contains` — умова закриття, а не доказ коду: на `null`
він відповідає 21. Поки цю зміну не задеплоєно, працюючий сервіс ревізії не має (`/healthz` без поля
`revision`), і `deployed --contains` відповідає 21. **«Устоявся» говорить про процес data-agent, не про бота.** Якщо відкат сам зламався
посередині (`rollback_failed` в автодеплої) або був обірваний (тік убито за таймаутом systemd, алерт
«ROLLBACK INTERRUPTED»), data-agent лишається на новому коді з наростаючим uptime й проходить поріг: у
цьому стані бот зупинений або наполовину відновлений, а власник має алерт автодеплою, але
`deployed --contains` цього не розрізняє. Відкат на коміт без кроку перезапуску data-agent його не
перезапустив би, але продакшен і `main` цей крок уже мають (з #1019), тож це стосується лише ручного
деплою старішого коміту. **Щоденний звіт юніта не бачить**: падіння
data-agent видно лише в попередженні деплою й у журналі.

## 6. Доказ реплею

Реплей біжить **на боці клієнта** кодом того дерева, з якого запущений; сервер дає лише зліпок і
пошук. Отриманий зліпок реплей не змінює й не мігрує.

### 6.1 Як зібрати

Один зліпок на обидва дерева; дерево `origin/main` — окремим worktree; гілка фіксу — закомічена.

```bash
EVID=/абсолютний/шлях/поза/обома/деревами
mkdir -p "$EVID"
npm run -s data-agent -- snapshot --out "$EVID/snapshot.db"     # ОДИН раз

git fetch origin main
git worktree add --detach ../wbb-main origin/main
(cd ../wbb-main && npm ci)

# Частина 1: матчер каталогу
(cd ../wbb-main && npm run -s replay:links -- --snapshot "$EVID/snapshot.db" --out "$EVID/links-main.json")
npm run -s replay:links -- --snapshot "$EVID/snapshot.db" --out "$EVID/links-branch.json"
npm run -s replay:diff -- --before "$EVID/links-main.json" --after "$EVID/links-branch.json"

# Частина 2: рядки issue (потребує DATA_AGENT_URL; витрачає клас search)
(cd ../wbb-main && npm run -s replay:issue -- --snapshot "$EVID/snapshot.db" --issue <n> --out "$EVID/issue-main.json" --max-rows <n>)
npm run -s replay:issue -- --snapshot "$EVID/snapshot.db" --issue <n> --out "$EVID/issue-branch.json" --max-rows <n>
npm run -s replay:issue-diff -- --before "$EVID/issue-main.json" --after "$EVID/issue-branch.json"
```

- Обидва прогони — на тому самому зліпку (перевіряється `snapshotSha256` — хеш розпакованого файлу,
  той самий, що `fileSha256` у звіті `snapshot`), тій самій машині й тій самій версії Node.
- `replay:links` без мережі, ~13 с. `replay:issue` пробує рядки живим пошуком через skill `search`:
  перед запуском переконайся, що `budgetRemaining.search` вистачає на обидва прогони
  (2 × (2 + рядки × 8), §4) і щонайменше K + 2 на кожен (§4). Залишок без витрат показує
  порожня сторінка `adjudicate`:
  `npm run -s data-agent -- adjudicate --issue <n> --after-beer-id 999999999`.
- **`--beer-ids <id,id,…>`** замість `--issue` (рівно один із двох) пробує названі рядки, які **не мають
  issue**; у файлі й stdout тоді `"issue": null`. Id, що не є живою сиротою без issue у зліпку, — помилка до
  першого пошуку, з переліком таких id. Вердиктів із такої проби не роблять: `adjudicate` і `apply` приймають лише issue.
- **`--max-rows <n>`** (ціле ≥ 1; без прапорця межі немає) зупиняє пробу після `n` рядків, які **були
  пробувані**: рядок, якого проба не бере (знятий з обліку чи вже зв'язаний), межу не витрачає.
  Рядки йдуть за зростанням `beer_id`, тож обидва прогони з тим самим `n` на тому самому зліпку
  беруть той самий префікс і пара виходить парною — **лише якщо гілка не міняє відбір і порядок
  рядків проби** (`src/jobs/adjudicate-issue-rows.ts`); інакше `replay:issue-diff` порівняє тільки
  рядки, пробувані в обох, і це видно з `notPaired`. Без межі прогін `main` може з'їсти бюджет, і
  гілці не лишиться рядків. Рядки після межі — `unreached`, `stoppedBy` = `"max-rows"`, закривна
  канарка виконується й тоді; межа, що дорівнює кількості рядків чи більша, нічого не зупиняє
  (`stoppedBy` лишається `null`). Якщо межа й бюджет зупиняють на одному й тому самому рядку, у
  `stoppedBy` — `"max-rows"` (межа перевіряється першою). Як поділити бюджет: `n` = ⌊(`budgetRemaining.search` − 4 − A) / (2 × K)⌋,
  де A — скільки разових викликів `search`/`hydrate` викликач лишає собі між двома прогонами (0, якщо
  жодного; інструкція агента `docs/agent/triage-fixer.md` бере A = 30), а K — **одне** число: `callsPerRow` сервера. Його (разом із `budgetRemaining.search`) безкоштовно
  дає `npm run -s data-agent -- adjudicate --issue <n> --after-beer-id 999999999` (порожня сторінка
  відповідає до перевірки бюджету, нічого не витрачає й повертає обидва поля; якщо поля `callsPerRow`
  немає — сервіс старіший, §5.4), і те саме значення передається як `--calls-per-row` **обом** прогонам.
  Якщо `n` < 1 — прогін не запускати (`--max-rows 0` — помилка виклику, код 2). 4 — дві канарки на прогін (відкриваюча й закривна), помножені
  на два прогони. За типових значень 300 / 90 / 8 (ліміт / резерв `adjudicate` / K) клас `search` —
  300 − 90 = 210, тож з A = 0 `n` = ⌊(210 − 4) / 16⌋ = 12 (найгірший випадок 4 + 2 × 12 × 8 = 196 слотів),
  а з A = 30 `n` = ⌊(210 − 4 − 30) / 16⌋ = 11 (4 + 2 × 11 × 8 = 180 слотів плюс 30 разових = 210).
  Це виконується лише за двох умов: драбина запитів жодного рядка не потребує більше за K пошуків
  (дорожчий рядок завершує прогін як `refused`, і його рядки лишаються непарними — це видно в
  `notPaired`) і ніхто інший не витрачає клас `search` між читанням і кінцем другого прогону;
  `budgetRemaining.search` читай безпосередньо перед обома прогонами. Ту саму межу передай обом прогонам: якщо `maxRows`
  двох файлів різні, `replay:issue-diff` попереджає в stderr.
- `replay:issue` працює на робочій копії зліпка (`issue-<n>-<uuid>.db` у теці `--out`), на якій
  знято маркери `unrescued` цього issue, тож пробуються й рядки, на яких попередній фікс не
  спрацював (`wasMarked: true`, лічильник `marked`). Копія видаляється наприкінці; сам зліпок
  лише читається як байти. Снапшот у WAL-режимі чи не SQLite — відмова до копіювання.
- Файл `replay:issue` — JSON з відступом у два пробіли; по рядку на кожен пробуваний рядок issue,
  за зростанням `beerId`; `bid` — bid Untappd, до якого зіставлено врятований рядок, `null` для
  решти вердиктів:

  ```
  { "beerId": 4, "verdict": "rescued", "bid": 4004, "wasMarked": false }
  { "beerId": 9, "verdict": "unrescued", "bid": null, "wasMarked": true }
  ```

  Stdout `replay:issue`:
  `{"issue":…,"counts":{"rowsTotal":…,"probed":…,"rescued":…,"unrescued":…,"inconclusive":…,"unreached":…,"marked":…},"stoppedBy":null|"budget"|"refused"|"max-rows","maxRows":null|<n>,"snapshotSchemaVersion":…,"codeSchemaHead":…,"schemaMismatch":…}`.
- Stdout `replay:diff`:
  `{"before":"<sha7>","after":"<sha7>","dirty":…,"snapshotSha256":"…","compared":…,"changed":…,"onlyInBefore":…,"onlyInAfter":…}`.
- Stdout `replay:issue-diff`:
  `{"issue":…,"before":"<sha7>","after":"<sha7>","dirty":…,"snapshotSha256":"…","maxRowsBefore":null|<n>,"maxRowsAfter":null|<n>,"probedAtBefore":"…","probedAtAfter":"…","paired":…,"rescuedBefore":…,"rescuedAfter":…,"newlyRescued":[…],"lostRescue":[…],"rescueMoved":[…],"rescuedAfterInconclusive":[…],"inconclusiveAfterRescued":[…],"notPaired":…,"inconclusive":{"before":…,"after":…}}`.
  `rescueMoved` — рядки, врятовані з обох боків, але до **різних** відомих bid (вони й далі
  рахуються в `rescuedBefore`/`rescuedAfter`; файл без `bid` у цей список не потрапляє ніколи).
  Stderr, кожен рядок лише коли стосується, у такому порядку: `replay: a file carries no code
  revision`; `replay: a file was produced by a dirty working tree — it does not describe a commit`;
  `replay: the two runs used different --max-rows (<a> vs <b>) — only rows probed by both are compared`
  (`none` — файл без межі, зокрема старого формату; код виходу не міняється);
  `replay: the two runs are more than 6 hours apart — live search answers may have changed between
  them`; `replay: nothing was paired — this result proves nothing`.
- Файл `replay:issue` без поля `maxRows` (старий формат) читається як `maxRows: null`.
- Файл без `codeRevision` (зібраний деревом, старішим за цю перевірку) приймається: його ревізія —
  `unknown`, у stderr `replay: a file carries no code revision`.

### 6.2 Що цитувати в PR

Блок «Доказ реплею», дві частини різної сили:

Спільне для обох частин: обидва коміти й чистота дерев (`before`, `after`, `dirty`); **той самий**
`snapshotSha256` у частині 1 і частині 2, і він збігається з `fileSha256` зі звіту `snapshot`; `builtAt`
зліпка.

1. **`replay:diff`** — увесь рядок stdout (`before`, `after`, `dirty`, `snapshotSha256`, `compared`,
   `changed`, `onlyInBefore`, `onlyInAfter`), `counts` обох файлів `replay:links` (`replayed`,
   `pinned`, `noTapRow`, `emptyRef`), `schemaMismatch` і формулювання покриття (§6.3). При коді 3 —
   усі рядки змін зі stderr. **`compared` завжди стоїть поруч із `changed`**: «0 змінено» без
   знаменника нічого не каже.
2. **`replay:issue-diff`** — увесь рядок stdout (див. §6.1), обидва `probedAt` (`probedAtBefore`,
   `probedAtAfter`), `counts`, `stoppedBy` і `maxRows` обох файлів `replay:issue`, для кожного врятованого рядка
   `beerId → bid` (з файлів `replay:issue`) і формулювання заявки (§6.4). `newlyRescued` — лише
   переходи `unrescued` → `rescued`; рядок із `inconclusive` з будь-якого боку туди не потрапляє.
   Кожен запис у `rescueMoved` означає, що `main` і гілка знайшли для цього рядка **різне** пиво, —
   його треба пояснити в PR. Попередження про 6 годин означає, що прогони розділяє понад шість годин
   і живий пошук міг змінитися між ними без жодної зміни коду: різниця може бути не від фіксу.

Будь-яке попередження зі stderr (брудне дерево, відсутня ревізія, різні `--max-rows`, 6 годин) — теж у блок.

### 6.3 Що доводить `replay:links` (формулювання покриття)

> `replay:links` наново запускає матчер каталогу цього чекауту на кожному незакріпленому рядку
> `match_links`, який має в прод-зліпку рядок крана з непорожнім ref (M таких). Він викликає
> продакшн-функції в продакшн-порядку з `refresh-ontap` — `listBeerCatalog` →
> `prepareCatalogChunked` → `resolveTapIdentity` → `matchPrepared` →
> `findActiveDispositionForBeer` — на назві, броварні, ABV і стилі найновішого збереженого рядка
> крана; сам потік керування на один кран (кілька рядків) — копія циклу `refreshOntap`, а не виклик
> у нього. «Змінено 0 з M порівняних» доводить, що на цьому зліпку матчер гілки дає ту саму
> відповідь, що й матчер `main`, для кожного з цих M лінків. Це не означає, що прод злінкував би їх
> так само: `null` означає «матчер нічого не знаходить», а прод може зберегти запам'ятоване злиття
> (#366) або створити сироту. Він нічого не каже про крани, яких у зліпку немає: закріплені лінки,
> лінки, чиї крани застаріли, і крани, які прод відкидає чи фільтрує до збереження. Він не бачить
> змін у парсері сторінки крана, межі напою, створенні й злитті сиріт, inline-enrich чи будь-якому
> іншому викликачі матчера (`/match` з аліасами, пошук Untappd і enrich). **Він не запускає
> `lookupBeer`**, тож для фіксу в пошуку Untappd, де живе більшість фіксів сиріт, «0 змінено» не
> доводить нічого — такий фікс доводить частина 2. Фікс у цих місцях потребує власного доказу. Він
> також **не доводить, що два файли зібрано саме з `main` і гілки** — тому цитуються обидві
> ревізії (§6.5). Обидва прогони мусять бути на тому самому зліпку (`sha256` перевіряється), тій
> самій машині й версії Node.

Сліпі плями: (1) усе до збереження — `parsePubPage`, `ontapTapExclusion`; (2) фікс
`resolveTapIdentity`, що рятує кран, який зараз відкидається (рядка лінка, по якому йти, немає);
(3) усе після промаху — шлях сироти, запам'ятоване злиття, inline-enrich, `prepared.add` посеред
прогону (усе згортається в `null`); (4) закріплені лінки (44) і лінки із застарілими кранами
(2 069 на 01.12.2026); (5) кожен викликач матчера, крім шляху ontap. Видно: предикат
`listBeerCatalog`, `prepareCatalogChunked`, `matchPrepared`, нормалізацію так, як її вживає матчер,
`isOntapEmptyTapRef`, напрям «відкинути» в розв'язанні ідентичності.

### 6.4 Що доводить `replay:issue` (формулювання заявки)

> Файл `replay:issue` каже, скільки рядків одного issue пошук на коміті `codeRevision.commit`
> зіставив через сьогоднішній живий пошук Untappd, на одному зліпку з `snapshotSha256`. Він
> називає `rescued` / `unrescued` / `inconclusive` із `probed`, з `rowsTotal` як знаменником і
> `unreached` та `marked` поруч. Він нічого не каже про рядки, яких не досяг: вони пораховані, але не
> перелічені; його `unrescued` — вердикт про цей код на цьому зліпку й ніде, крім файлу, не
> записується. `replay:issue-diff` порівнює лише рядки, пробувані в обох файлах, тож коротший
> прогін не видасться гіршим; рядки, пробувані лише одним прогоном, рахуються як `notPaired`. Два
> прогони різняться не лише кодом, а й часом, а рядок `inconclusive` з будь-якого боку — тимчасова
> помилка, а не свідчення. `paired` 0 або файл із `probed: 0` не доводять нічого.

### 6.5 Межі перевірки ревізії

Кожен файл реплею несе `codeRevision`: `git rev-parse HEAD` дерева і `dirty` — чи відрізняється код
від коміту: змінено відстежуваний файл (`git status --porcelain --untracked-files=no`) **або** є
невідстежуваний файл під `src/` чи `scripts/` (`git status --porcelain --untracked-files=all -- src
scripts`). Інші невідстежувані файли (вивід і чернетки агента в `tmp/`, файли в корені) не
рахуються. Брудне дерево
не зупиняє реплей, але stderr каже `replay: working tree is dirty — this file does not describe a
commit`. `replay:diff` і `replay:issue-diff` відмовляють порівнювати два файли з того самого
чистого коміту (`replay: both files were produced by the same commit <sha7>`); якщо хоч один брудний —
порівнюють і попереджають.

Що це доводить: два файли не зібрані тим самим чистим комітом, а брудне дерево чи відсутня ревізія
видно як `dirty: true` / `unknown`. Чого не доводить: що записаний коміт справді дав ці відповіді
(файли не підписані, їх можна відредагувати руками); що два різні коміти різняться кодом матчера;
що код поза `src/` і `scripts/` або файл, ігнорований git, не вплинув на прогін.

## 7. Застосування вердиктів людиною (запасний шлях)

На стадіях 1–2 це був єдиний шлях. Зі стадії 3а файл, який лишив `adjudicate`, застосовує сам
сервіс (`apply --verdict <verdictId>`, §5.2). Ця ручна процедура лишається **запасною** — коли
`apply` недоступний: сервіс відповідає `db_not_writable` (код 19: гранту немає чи його зламано —
наприклад, після заміни `bot.db`, §8; виправлення — `sudo bash deploy/install-data-agent.sh`), або
сервіс старший за `apply` (код 1, `unknown skill`). Тоді вердикти йдуть людині, як на стадії 2, і
застосовуються так:

- Файл: `<тека стану>/verdicts/<verdictId>.json`, на хості
  `/var/lib/wbb-data-agent/verdicts/<verdictId>.json`; режим 0600, власник `wbb-data-agent`, тека
  стану — 0700. Ні оператор, ні користувач бота прочитати його не можуть, тож **потрібне ручне
  копіювання під root** (пароль sudo). Файли старші за 7 днів сервіс видаляє сам.
- Команда застосування (`scripts/adjudicate-runner.ts`) пише в `bot.db`, тож іде від користувача
  бота з розгорнутого чекауту, як інші команди обслуговування БД (`deploy/README.md`, «Operate»).
- **Вікно свіжості — 4 години від `probedAt`** (`STALE_VERDICT_FILE_MS`): старший файл
  відхиляється, `--force` обходить лише вік. Копіюй і застосовуй одразу після `adjudicate`.

```bash
ID=<verdictId>
sudo install -m 600 -o warsaw-beer-bot -g warsaw-beer-bot \
  /var/lib/wbb-data-agent/verdicts/$ID.json /tmp/verdict-$ID.json
sudo -n -u warsaw-beer-bot bash -lc \
  "cd /opt/warsaw-beer-bot && npm run adjudicate -- --apply /tmp/verdict-$ID.json"
sudo -n -u warsaw-beer-bot bash -lc "rm /tmp/verdict-$ID.json"
```

Що перевіряє `--apply` до запису: друкує, що застосовує (issue, `probed_at` і вік, підсумок);
відмовляє, якщо час проби в майбутньому або файл старший за вікно (без `--force`); відмовляє цілком і з
`--force`, якщо у файлі є `rescued`, а його `code_revision` порожній або не дорівнює ревізії розгорнутої копії
(між пробою й застосуванням був деплой, або команду запущено з git-чекауту); далі кожен
вердикт `rescued`/`unrescued` звіряється з поточним рядком однією транзакцією і пропускається з
причиною (`missing`, `not_orphan`, `retired`, `issue_moved`, `input_changed`, `lookup_moved`), якщо
рядок зрушив від часу проби. `lookup_moved` дає й маркер `unrescued`, відмінний від того, який бачила
проба: його замінив новіший вимір (#1087). `inconclusive` і `already_marked` не пишуться ніколи
(`already_marked` проба з #1087 не видає; поле лишилось для старих файлів). Вихід — рядок
`unrescued marked …; rescued marked …` і по рядку на кожен пропуск.

Файл, який застосовувати не треба, просто лишається: його прибере семиденне очищення.

## 8. Експлуатація

**Стан** (тека стану, `StateDirectory`, 0700):

| Що | Де | Хто прибирає |
|---|---|---|
| денний бюджет | `search-budget.json` (`{"day":"YYYY-MM-DD","used":{"search":…,"adjudicate":…}}`) | новий день UTC перезаписує при першому списанні |
| файли вердиктів | `verdicts/<uuid>.json`, 0600 | старші за 7 днів — при старті й після кожного збереження |
| зліпки | `snapshots/<uuid>.db.gz` + `<uuid>.json` (sha256, розмір, `builtAt`, звіт) | після кожної побудови: три найновіші плюс до семи молодших за 15 хв (повільний клієнт може ще завантажувати) — не більше 10 |
| уламки перерваної побудови | `snapshots/*.db`, `*.db.tmp`, `*.db.tmp-journal`, `*.db.gz.tmp`, `*.json.tmp`, `<uuid>.json` без gzip | при старті (у журналі `data-agent: removed snapshot leftovers`) |
| задачі A2A | пам'ять процесу | завершена живе 15 хв; не більше 500, старші завершені витісняються першими |

**Журнал:** `journalctl -u wbb-data-agent` (JSON pino). На кожен виклик зареєстрованого skill-а —
один рядок `data-agent: skill call` з `skill`, `outcome` (`completed`/`refused`/`failed`),
`reason` при відмові й `ms`; запит у рядок не потрапляє. Окремо: `data-agent: adjudicate verdict
file stored` з `verdictId` і підсумком; `data-agent: skill failed` з помилкою (викликач бачить лише
`skill failed: <id>`); `data-agent: invalid skill input` з issues zod (можуть цитувати вхід — лише в
журнал).

**Рестарт.** `Restart=on-failure`, `RestartSec=5`; п'ять стартів за 300 с — юніт `failed`
(`start-limit-hit`), далі `sudo systemctl reset-failed wbb-data-agent && sudo systemctl start
wbb-data-agent` після усунення причини. На SIGTERM сервіс закриває слухача, через 5 с
(`SHUTDOWN_GRACE_MS`) рве відкриті з'єднання; `TimeoutStopSec=20`. Побудову зліпка не чекає (уламки
приберуться при старті); прогін `adjudicate`, що йшов, зникає без файлу, а витрачені слоти
лишаються витраченими. Задачі після рестарту невідомі: клієнт виходить з кодом 1 і сам не
перезапускає.

**Ревізія.** Після збірки (`npm run build`), до рестарту бота `deploy/deploy.sh` пише в
`/opt/warsaw-beer-bot/dist/REVISION` sha коміту, з якого зібрано `dist/` (тимчасовий файл і `mv`,
від імені користувача бота). Брудне дерево записує слово `dirty`: дерево судять за станом, який ішов у rsync (`git status --porcelain --untracked-files=normal` перед rsync) і за станом у момент запису; брудним вважається, якщо брудний будь-який із двох знімків або `git status` зазнав збою. Третя причина `dirty` — `HEAD`, який біля знімка перед rsync або в момент запису не збігається з комітом, допущеним на початку деплою (`git rev-parse --verify 'HEAD^{commit}'` вдруге), або не читається. Той самий висновок очищає базу автодеплою; останній перед `record-deployed.sh` крок так само вважає збій `git status` брудним деревом і порівнює `HEAD` з допущеним комітом: інший коміт чи збій читання — база очищається.
Сервіс читає файл один раз при старті й показує в `/healthz` (`revision`; відповідь іде з `Cache-Control: no-store`) та в `codeRevision`
відповідей `adjudicate` і `closeout`; відсутній, порожній, `dirty` чи не 40-hex файл — `null`. Невдалий
запис — `WARNING: could not write …/dist/REVISION` у stderr, деплой не падає. Кожен деплой стирає
`dist/` разом зі старим `REVISION` (`--delete-excluded`), тож відкат за цей крок лишає «невідомо», а
не застарілий sha.

**Деплой.** `deploy/deploy.sh` після рестарту бота робить `sudo -n systemctl restart
wbb-data-agent`, лише якщо юніт встановлено (`systemctl cat`). Невдача — `WARNING:` у stderr з
порадою `journalctl -u wbb-data-agent -n 50`; код виходу деплою не змінюється. Автодеплой викликає
той самий `deploy.sh`. Деплой не ставить юніт і `sudoers` наново: PR, що міняє
`deploy/wbb-data-agent.service` або `deploy/sudoers.d/wbb-data-agent`, іде з `[deploy:hold]`, а людина
повторює `sudo bash deploy/install-data-agent.sh` (запущений юніт він вмикає й перезапускає, лише
якщо цей запуск змінив файл юніта або грант). Контролер образу й release control plane data-agent не знають.

**Відкат коду.** Старіший `deploy.sh` кроку data-agent не має: процес у пам'яті лишається на
новішому коді до наступного рестарту. Після відкату за коміт, що приніс `dist/data-agent/`, старт
юніта пропускається через `ConditionPathExists=/opt/warsaw-beer-bot/dist/data-agent/index.js` — без
помилки й без циклу рестартів, а `systemctl restart` такого юніта — успішна порожня дія. Власного
стану в БД сервіс не має: `apply` пише ті самі маркери, що й `npm run adjudicate -- --apply`, і
старіший код їх читає як завжди; право запису (ACL) після відкату лишається, але користуватись ним нікому.

**Відновлення `bot.db`.** `apply` відкриває БД за шляхом при кожному виклику, а `adjudicate` і
`closeout` читають через хендл, відкритий при старті сервісу. Тому при старті сервіс запам'ятовує,
який файл відкрив (пристрій та inode, узяті до й після відкриття хендла; якщо вони різні або файл
зник, хендл закривається і старт падає), і після відновлення `bot.db` (файл підмінено через `mv`) чи
будь-якої іншої заміни `apply` відмовляє `db_not_writable` — з попередженням у журналі, що файл БД
замінено і сервіс треба перезапустити, — доки сервіс не перезапустять; `applyWritable` тим часом
`false`. `apply` звіряє файл двічі: до відкриття хендла на запис і після, до першого запису (збіг
відмовляє так само, хендл закривається). Так `apply` не пише в іншу базу, ніж ту, яку читають
`adjudicate` і `closeout`; лишається лише подвійна підміна між двома перевірками (файл замінили й
повернули), а перейменовувати в теці БД можуть тільки бот і root.

**Право запису після заміни `bot.db`.** Запис сервісу в `bot.db` — це ACL-запис, чия маска
показується як біти групи. `db-snapshot.sh restore` (відкат автодеплою) переносить на відновлений
файл увесь ACL файла, який він замінює (`getfacl -cp | setfacl --set-file=-`), тож маска лишається
`rw-`, а запис із типового ACL теки, якого живий файл не мав, права не дістає; без `getfacl`/`setfacl`
— лише режим (`chmod --reference`); файла, який замінювати нічим, він не має — тоді режим зліпка.
Якщо скопіювати ACL не вдалося, `restore` прибирає свою копію `bot.db.restore-partial` і виходить з
кодом 1: `bot.db` не замінено.
У будь-якому разі після відновлення сервіс треба перезапустити (абзац вище). Будь-яка інша заміна — `litestream restore` з обміном
файлів, ручна копія — дає файл без потрібної маски або без запису взагалі, і `apply` відповідає
`db_not_writable`, доки людина не перезапустить `sudo bash deploy/install-data-agent.sh` (він же
перезапустить юніт, і `adjudicate`/`closeout` побачать нову БД). Перевірка — `applyWritable` на
порожній сторінці (`bash scripts/data-agent-smoke.sh --issue <n>`).

**Хмарний гейт** (`scripts/cloud-agent/`; на хості бота не запускається: `setup.sh` відмовляє, якщо є
`/etc/wbb-data-agent` чи `/opt/warsaw-beer-bot`). `bash scripts/cloud-agent/gate.sh [--only
test|typecheck|build]`; останній рядок stdout — `GATE: PASS` або `GATE: FAIL <ci|test|typecheck|build|preflight>`.
Перед кроками stderr називає, що перевіряється: `gate tree: <sha> clean` або `gate tree: <sha> dirty` (від root — про копію, на якій біжать кроки: sha — `git -C <копія> rev-parse HEAD`, `clean` — порожній `git -C <копія> status --porcelain`, обидва прочитано після `git clone` і `rsync`, до передачі копії `wbbagent`; тож якщо чекаут зрушив, поки робилася копія, рядок називає те, що перевірено, а не чекаут; якщо котрась із двох команд падає — `GATE: FAIL preflight`, код 3. Без root кроки біжать на місці, і рядок — за `git status --porcelain` дерева, з якого запущено. Рядок один на прогін; його друкує лише батьківський процес від root — після того, як копію зроблено, і до запуску повторного прогону; відмова самого батька (усі відмови й збої копіювання вище) його не друкує; а якщо власний preflight повторного прогону падає (не той Node чи Python у `PATH` користувача `wbbagent`), це стається вже **після** рядка і закінчується `GATE: FAIL preflight`. Тож один рядок нічого не доводить: зелений гейт — це рядок разом з `GATE: PASS` останнім рядком stdout і кодом 0. Останній рядок батько приймає лише точний — `GATE: PASS` або `GATE: FAIL <крок>`, де крок — `preflight`, `ci`, `test`, `typecheck` чи `build`; будь-що інше він замінює на `GATE: FAIL preflight`. Змінні `GIT_DIR`, `GIT_WORK_TREE` та інші `GIT_*` гейт скидає на початку, тож git читає теку, на яку його спрямовано). `clean` значить лише порожній `git status --porcelain`: ігноровані git файли (`extension/node_modules/`, `dist/`, `*.db`) у копію гейта все одно потрапляють; виключених `.env*`, `tmp/` і кореневого `node_modules` у копії немає, тож вони її не роблять `dirty`. Цей рядок цитують поруч із `GATE: PASS`. Прогін триває 5–8 хвилин — запускати у фоні. Від root обгортка робить незалежну копію в новій теці `/opt/wbb-gate/gate.XXXXXX` (`/opt/wbb-gate` — тека root:root 0755, її створює `setup.sh`; без неї або з іншим власником обгортка відмовляє; користувачеві `wbbagent` віддається лише цей щойно створений лист, а `HOME` гейта лишається його домом) (`git clone`, потім
поверх нього робоче дерево через `rsync --delete`, без `/.env`, `/.env.*` і `/tmp`, тож зміни без коміту, нові й видалені файли
враховано; якщо перезапуск від `wbbagent` скінчився без рядка `GATE:`, обгортка сама друкує `GATE: FAIL preflight`; останній рядок дитини звіряється з її кодом виходу (`GATE: PASS` лише з 0, `GATE: FAIL …` лише з ненульовим), розбіжність — `GATE: FAIL preflight`, код 3, обидва значення в stderr; працює й зі зв'язаного worktree; `--delete` торкається лише щойно створеної теки; решту нічого не видаляє): кожен такий прогін лишає копію з
`node_modules` (~250 МБ). У хмарній пісочниці її ніхто не прибирає: вона зникає разом із сесією. Клон у хмарі неглибокий: `git fetch --unshallow`
потрібен і для `deployed --contains`, і для `detent cross-review`.

**Щоденний звіт** юніт поки не бачить: збій видно лише в попередженні деплою й у журналі.

## 9. Відомі обмеження

- **Рядок, що приєднався до issue нижче курсора** посеред гортання, у цьому проході не пробується.
  Тому «прохід завершено» не означає «issue готове»: це вирішує `closeout`, який бачить кожен рядок.
- **Тиха поломка пошуку посеред прогону.** Канарки з обох боків ловлять поломку, яка валить і
  канарку; порожні відповіді на звичайні запити при живій канарці (#576) дають хибні `unrescued`.
  Канарки посеред прогону — до стадії 3.
- **Перша спроба — з IP сервера**, проксі лише після 401/403 (§4).
- **Зліпок може бути старим** до `DATA_AGENT_SNAPSHOT_REUSE_SECONDS`: вік видно з `builtAt`.
- **Дедлайн клієнта 15 хв.** Довга сторінка `adjudicate` на сервері продовжується: клієнт
  отримує код 1, а повтор — `busy`, доки прогін не скінчиться. `verdictId` такого прогону є лише в
  журналі (`adjudicate verdict file stored`); повтор з тим самим курсором пробує рядки наново.
- **Копія зліпка `replay:issue`** (~19 МБ, `issue-<n>-<uuid>.db` у теці `--out`) лишається після
  Ctrl-C чи SIGKILL — видалити вручну.
- **Погляд `replay:issue` на бюджет** — з останньої відповіді; якщо інший клієнт витрачає
  паралельно, він застаріває, і рядок обривається відмовою сервера (`stoppedBy: "refused"`).
  `stoppedBy: "refused"` дає й власний запобіжник клієнта на останньому слоті. Відмова на
  **закривній** канарці відкидає весь прогін (код відмови 10–15, файлу немає), хоча слоти витрачено.
- **Перевірка ревізії** не бачить коду поза `src/` і `scripts/` та файлів, ігнорованих git, і не захищає від ручної правки файлу реплею (§6.5).
- **Один екземпляр** smoke-тест перевіряє `pgrep` за аргументами: запуск із чекауту теж
  рахується, і тоді перевірка падає, навіть якщо він нешкідливий.
- **`decide` ходить у GitHub без токена.** Ліміт публічного API — 60 запитів на годину на IP хоста;
  повний доказ мерджу — п'ять запитів плюс по одному на кожен додатковий змерджений PR коміту файла
  (відмова раніше коштує менше), а вичерпаний ліміт — `github_unavailable`, рішення чекає наступного прогону.
- **Змерджений файл рішення — чинна згода, доки він на `main`.** Журналу виконаних рішень і вікна
  свіжості немає: якщо стан знову стане таким, як описує файл (наприклад, власник зняв пін руками й
  повернув рядку `untappd_id = NULL`), той самий `decide --id` поставить пін знову. Відкликати рішення —
  зняти пін руками **і** видалити його файл PR-ом, що міняє лише `decisions/`: видалений файл
  відповідає `decision_not_merged`. Для `merged` повтор на практиці блокує те, що відтворена сирота має
  новий id (`decision_stale`); для `set` — ні. Згоду доведено один раз, до виклику Untappd, а запис
  іде протягом цього виклику (щонайбільше таймаут гейта): відкликання, змерджене в це вікно, `decide`
  не бачить — повторний доказ коштував би ще п'ять запитів до GitHub на рішення з 60 на годину.
- **Людину за мерджем дані GitHub не доводять.** `decide` перевіряє, що файл прийшов на `main`
  змердженим PR, який міняв лише `decisions/`, але хто натиснув мердж — ні: дії хмарного агента
  записані під логіном власника, а маркер застосунку стоїть не на всіх (П3 спеки). «Мердж = згода»
  тримається на правилі «агент не мерджить», а не на замку.
- **Пін прив'язаний до написання на крані.** `pinMatch` закріплює кожен лінк рядка за парою
  (написання, броварня); якщо паб колись назве так інше пиво, пін стане хибним і сам не виправиться.
- **`sudoers`** називає оператора `ysi`, як і сусідні файли; інший оператор — правка файлу.
- **Грант — межа коду, не ОС.** Після `install-data-agent.sh` процес сервісу може виконати будь-який
  SQL у `bot.db`, `bot.db-wal`, `bot.db-shm`: «лише маркери вердикту» тримає код `apply`, а не права
  файлів. Токен сам по собі досягає лише зареєстрованих skills, тобто з записів — лише `apply` і `decide`;
  зламаний процес сервісу (Express і A2A SDK дивляться в інтернет) досягає всієї БД.
- **Нові файли в теці БД успадковують запис для сервісу.** Типовий ACL теки діє на будь-який файл,
  створений у ній: файл, створений з режимом 664 (наприклад ручна копія `bot.db`), сервіс може
  писати. З режимом 644 маска `r--` — не може. Створити чи видалити файл у теці сервіс не може.
  Важливо: з типовим ACL umask у цій теці більше не обрізає права групи — їх задає режим, з яким
  програма створює файл (Node типово просить 666), тож файл, який бот створив би тут без явного
  режиму, сервіс міг би писати; нові підтеки теж успадковують типовий ACL. Сьогодні бот нічого такого
  тут не створює (`fest-mcp-oauth.json` пишеться з 0600, наявні підтеки старші за грант); новий код,
  що пише в цю теку, мусить задавати режим явно.

**Перевірити на хості** (жоден тест цього не покриває). Чотири невідомі, які видно лише на хості:

1. старт data-agent при зупиненому боті, коли бот уже зробив checkpoint і прибрав `-wal`/`-shm`:
   читач без права запису в теку може не відкрити БД;
2. запис `apply` усередині простору імен юніта (`ProtectSystem=strict`, `ReadWritePaths=` на
   теці, ACL на файлах): що `applyWritable` дорівнює `true` і що перший справжній `apply`
   записує (smoke-тест бачить лише перше);
3. що `sudo -n systemctl restart wbb-data-agent` збігається з правилом через `secure_path`
   (`/usr/bin/systemctl`) — крок 4 §2 перевіряє це `sudo -n -l`;
4. що на новий хостнейм не діє політика Cloudflare Access (крок 5 §2).

Решта, що теж перевіряється лише наживо:

- що юніт читає `/opt/warsaw-beer-bot`; що всередині свого простору імен він не може створити файл
  у теці БД (перевірка smoke `test -w` теки дивиться лише права ззовні юніта); що не-власник
  відкриває живу WAL-БД лише на читання, поки бот працює, перевірено поза юнітом;
- рестарт бота, поки data-agent працює (буває на кожному деплої, не скриптовано);
- прапорці `useradd` на цьому дистрибутиві; `visudo -cf` і перейменування в справжньому
  `/etc/sudoers.d`;
- усе, що smoke-тест робить наживо: тунель, CLI проти публічної адреси, `sqlite3` на зліпку, файл
  бюджету, режим файлу вердиктів;
- що `npm run adjudicate -- --apply` з `/opt/warsaw-beer-bot` від користувача бота приймає
  скопійований файл вердиктів сервісу (§7, запасний шлях);
- що `setfacl` на справжній `/var/lib/warsaw-beer-bot` (файлова система хоста з ACL) дає те саме,
  що в тестах на тимчасовій теці, — рядок `grant: verified with getfacl` кроку 1 «Оновлення до
  стадії 3а».

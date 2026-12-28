# Кінцева тара в назві: ядро (сервер)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Кроки — чекбокси.

**Мета:** сервер читає `Origo - 500 ml can` як `Origo` у пошуку, `/match` і `/enrich`.

**Підхід:** одна функція читає хвіст тари; її кличуть чотири місця зі спеки §2. Друга функція розводить
записи-близнюки.

**Спека:** `docs/superpowers/specs/2026-12/2026-12-28-container-tail-identity-design.md`

**Поза планом:** адаптер, `spec.md`, інструкція, чейнджлог — план обв'язки після наскрізного рев'ю ядра,
той самий PR. Виконання: інлайн (усі задачі ділять `normalize.ts` і `lookupBeer`).

## Обмеження

- `beers.name` і збережені ключі не змінюються; міграції немає.
- Код ретраю #353/#862 не змінюється.
- Об'єм у дужках і слово тари без об'єму — не хвіст.

## Review Focus

- Назва зі самого стилю чи числа (`Porter 500ml`, `1664 - 500 ml can`) знаходить своє пиво (задача 1).
- Два записи різного об'єму без звичайного: береться той самий об'єм, у будь-якому порядку (задача 2).
- Запис із тарою не витісняє звичайного, навіть коли його ABV ближче (задача 2).
- `#19` з тарою не стає `#20` (задача 1).
- Рядок зі старим ключем лінкується, дублікат зливається (задача 3).

### Задача 1: читання назви

`src/domain/normalize.ts`: `containerTail(name): { base: string; ml: number } | null`,
`stripContainerTail(name): string`. Виклики: `stripSearchNoise`; `readProfileWithPolishAnchors`
(`digit-identity.ts`); запасне читання `nameIdentity`; вхід `lookupBeer`.

- [x] Таблиця §2 як `test.each`; П4 і П5 як тести `lookupBeer`/`matchBeer`; червоні → зелені
- [x] П'ять тестів #353/#862 за §4; пропуск рівних щаблів — на `Mind Haze CAN`

### Задача 2: близнюки

`NameDigits.containerMl?: number`; `digitIdentity` за таблицею §2; `dropContainerTwins(rows, nameOf, breweryOf)`
у `normalize.ts`, виклики в `lookupBeer` і матчері.

- [x] П6 і П7: пошук і матчер, обидва порядки

### Задача 3: сховище

`src/storage/container-tail.test.ts`, без змін коду.

- [x] (а) стара сирота → `matched`; (б) дублікат → `merged`, один рядок з bid; (в) ключі `origo` і
  `origo ml can` співіснують
- [x] Чекін, `ensureOrphan` і злиття дублікатів розрізняють об'єми (знахідки наскрізного рев'ю)

Наприкінці: гейт і наскрізне рев'ю ядра.

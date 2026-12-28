# Кінцева тара в назві: обв'язка (розширення й документи)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Кроки — чекбокси.

**Мета:** англійська версія Piwne Mosty дає ті самі картки, що й польська; `spec.md` описує нове правило.

**Спека:** `docs/superpowers/specs/2026-12/2026-12-28-container-tail-identity-design.md` §5

**Стан ядра:** наскрізне рев'ю знайшло шість зауважень; об'єм перенесено в `digitIdentity`, решту виправлено в ядрі.
Виконання: інлайн, той самий PR.

## Review Focus

- Закуска `- 150g can` у тимчасовій категорії — тихий пропуск, не пиво й не «не пиво» (задача 1).
- Картка без метаданих бере назву з видимого заголовка (задача 1).
- Польські картки без змін (наявні тести, задача 1).

### Задача 1: адаптер

`extension/src/sites/piwnemosty.ts` і тести.

- [x] `- N ml bottle|can`; `temporary category`; розділи `/eng_m_FOOD-SNACKS*`, `/eng_m_MERCHANDISE*`

### Задача 2: документи

- [x] `spec.md`, `docs/extension-install-uk.md`, `extension/CHANGELOG.md`

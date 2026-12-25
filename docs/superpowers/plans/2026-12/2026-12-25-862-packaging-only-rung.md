# План: щабель «лише тара» і токени `tuba` / `keg <літера>` у ретраї #353 (issue #862)

Спека: `docs/superpowers/specs/2026-12/2026-12-24-packaging-tuba-keg-letter-design.md` (змерджена в #1180).
Гілка: `claude/issue-862-packaging-only-rung`. Один PR; виконання — інлайн (`detent-pr-slicing`:
три задачі, кожна в одному-двох файлах, без нового модуля), без субагентів.

## Задача 1 — словник тари і `stripTrailingPackaging` (`src/domain/normalize.ts`)

- `PACKAGING_PATTERN`: `tuba` і `keg\s+[a-z]` перед голим `keg`.
- Спільний внутрішній `stripTrailingPackagingSeries` для обох проходів тари в
  `stripDescriptorAndPackaging` (правило не дублюється) і нова експортована
  `stripTrailingPackaging(rawName)` — лише кінцева серія тари й кінцеве тире; `null`, коли нічого не
  зрізано або нічого не лишилось.
- Тести в `src/domain/normalize.test.ts`: значення спеки §3 для обох функцій, зокрема побічний
  ефект `Smoked Tuba Stout` → `Smoked` і незмінний `Unity X KEG X Till English Porter`.

## Задача 2 — щабель А в ретраї #353 (`src/domain/untappd-lookup.ts`)

- Умова входу без змін. Щабель А (`packagingOnly`), коли він не `null` і відрізняється від
  повного зрізу: той самий `runGuardedNameRetry` (охорони класу алкоголю й ABV); термінальний
  результат повертається; `not_found` з кандидатами — `breweryNoiseTypoRescue`, щабель Б не
  запускається; нуль кандидатів — щабель Б, сьогоднішній код без змін.
- Тести в новому `src/domain/untappd-lookup.packaging-rung.test.ts`: точні списки запитів для
  обох рядків #862, хибного лінку П3б (`Corsendonk Agnus 2010` не запитується), відхиленого
  кандидата щабля А, охорони ABV, пропуску щабля А (`Mind Haze 473ml`), додаткового запиту для
  стилю перед тарою (`Oranjeboom Lager CAN`) і відсутності ретраю після непорожнього першого запиту.

## Задача 3 — `spec.md` і доказ

- Абзац «Zero-hit ретрай дескрипторів стилів та пакування (#353)»: нові токени, курованість
  словника, двощабельний ретрай із причиною.
- Гейт, рев'ю, `replay:diff` і `replay:issue-diff` для #862 на коміті PR (`docs/agent/triage-fixer.md` §6).

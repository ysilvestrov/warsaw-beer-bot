# План: взаємне підтвердження польських дробів хмелю у контекстному digitIdentity (#1088)

Спека: docs/superpowers/specs/2026-12/2026-12-15-1088-polish-hop-fraction-design.md (змерджена в #1123).
Один PR, три задачі, усі інлайн (зміна в межах 2 файлів + тести та spec.md, нових рішень немає —
усі ухвалено в спеці). Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — тести на межі та сценарій #1088 (src/domain/digit-identity.test.ts, src/domain/untappd-lookup.test.ts)

- src/domain/digit-identity.test.ts:
  - контекст #1088 (RECRAFT Brewery / Hazy Polish IPA Amora Preta & 3/20 14° проти ReCraft / Polish Hazy IPA: Amora Preta & Exp 3/20) → 'same', в обидва боки;
  - EXP 3/20 на вході проти голого 3/20 на кандидаті поза PolishHops → 'same';
  - негативні межі: голий 3/20 проти IPA без дробу → 'different'; 3/20 проти EXP 2/20 → 'different'; (kegged 3/20), #3/20, series 3/20, 3/20/2026, 2026 / 3/20 проти EXP 3/20 → 'different'; PŁ167 x 3/20 x 2/2 проти PŁ167 x EXP 3/20 → 'different'; безконтекстний eadNameDigits('Hazy Polish IPA Amora Preta & 3/20 14°') → { numbers: ['20', '3'], grades: ['14'], ... }.
- src/domain/untappd-lookup.test.ts:
  - сценарій #1088 (RECRAFT Brewery / Hazy Polish IPA Amora Preta & 3/20 14° @ 4.8% проти ReCraft — Polish Hazy IPA: Amora Preta & Exp 3/20, id 5487910) → matched id 5487910;
  - негативний сценарій із тим самим входом і кандидатом EXP 2/20 → 
ot_found.

## Задача 2 — взаємне підтвердження в src/domain/digit-identity.ts

- Додати peerConfirmedPolish?: ReadonlySet<string> до indHopSpans і eadProfile (eadNameDigits не змінюється).
- У indHopSpans для FRACTION_HOP (після POLISH_FRACTIONS.has, completeCode і !FRACTION_MARKER.test) зараховувати PolishHops:<fraction>, якщо peerConfirmedPolish?.has(fraction).
- У digitIdentity за наявності context виконати перший прохід eadProfile для обох сторін, зібрати підтверджені PolishHops:<fraction> першого проходу кожної сторони та за непорожньої множини перечитати парну сторону з peerConfirmedPolish.

## Задача 3 — оновлення spec.md та доказ

- spec.md: доповнити пункт «номерні хмелі (#664)» правилом взаємного підтвердження польських дробів 2/20, 3/20, 5/39 у контекстному порівнянні пари.
- Повний гейт (
pm run typecheck && npm test), 
pm run cross-review -- --author agy, eplay:links / eplay:diff та wbb_replay_issue / eplay:issue-diff на фінальному коміті.

# План: термінальний порятунок перекладу суто стильових назв у `lookupBeer` (#843)

Спека: `docs/superpowers/specs/2026-12/2026-12-21-843-style-translation-lookup-design.md` (змерджена в #1163).
Один PR, три задачі, усі інлайн (2 файли коду + їхні тести + `spec.md`, нових рішень немає — усі ухвалено в спеці).
Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — тести на чисті групи та термінальний крок (червоний етап)

- Додати модульні тести в `src/domain/style-identity.test.ts` для `styleTranslationGroup`, `qualifiedNameIdentity` і `survivingRawNameTokens` (включно з `Psenicne 12°`, `Weizen`, `HOEGAARDEN WHITE 11,7°`, `Hoegaarden Wit / Blanche`, негативними кваліфікаторами й символічними маркерами `White+`, `White +`, `Wit+`).
- Додати модульні тести `#843 style-translation rescue` у `src/domain/untappd-lookup.test.ts`: порятунок `39299` та `68654`, незмішування груп `hefeweizen`/`witbier`/`BLANC`, відмова при `abv: null`, `abv <= 0`, різниці ABV > `0.3%`, конкуренті без ABV, `2` різних `bid` у групі, обрізаній сторінці, прямому збігу в пулі, символічних маркерах та після ретраю `#353` (`Psenicne IPA 12°`).
- Переконатися, що нові тести червоні на поточному `main`.

## Задача 2 — `styleTranslationGroup` у `src/domain/style-identity.ts` та `styleTranslationRescue` у `src/domain/untappd-lookup.ts`

- Винести `survivingRawNameTokens` і `qualifiedNameIdentity` до `src/domain/style-identity.ts` (перевикористати в `untappd-lookup.ts` замість дублювання) та додати скінченні неперетинні групи `hefeweizen` / `witbier` і експортований хелпер `styleTranslationGroup`.
- Винести спільний детермінований відбір одного ABV-кандидата в `src/domain/untappd-lookup.ts` (для `initialismRescue` і `styleTranslationRescue`) та підключити термінальний крок `styleTranslationRescue` у `judge()` і в фінальний fallback `lookupBeer` перед `breweryNoiseTypoRescue`.
- Перевірити `npm test -- src/domain/style-identity.test.ts src/domain/untappd-lookup.test.ts` (зелені).

## Задача 3 — `spec.md`, гейт, cross-review і доказ реплею

- Дописати абзац про `styleTranslationRescue` (#843) у `spec.md` поруч із `#511`/`#483` із застереженням, що `normalizeName`, `STYLE_WORDS` і `/match` не змінюються.
- Прогнати повний гейт (`npm run typecheck && npm test`), `npm run cross-review -- --author agy`, `replay:links`/`replay:diff` та `wbb_replay_issue`/`replay:issue-diff` для `#843`.

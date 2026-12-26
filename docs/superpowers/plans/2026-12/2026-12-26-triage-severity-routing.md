# Тріаж бачить усі issue, а severity щодня рахується за живими кранами — план

**Спека:** `docs/superpowers/specs/2026-12/2026-12-26-triage-severity-routing-design.md`. Один PR, виконується в цій
самій сесії: частини спираються одна на одну й невеликі.

1. **Список issue** (`src/infra/github-issues.ts`): усі сторінки, без PR і повторів, понад 10 сторінок — помилка;
   `listLabelEvents`. У `unlock-fixed-orphans.ts` зникає запобіжник повної сторінки.
2. **Промпт** (`src/domain/triage-analysis.ts`, `triage-scope.ts`): `renderOpenIssues` — усі придатні issue, межа 80 000
   символів, тексти прибираються від найменш доречних.
3. **Охоплення** (`src/storage/issue_coverage.ts`): `orphansByIssue`, `issueCoverage`; запити в `docs/issue-severity.md` і
   `docs/agent/triage-fixer.md` дістають ті самі умови.
4. **Чия мітка** (`src/domain/orphan-severity.ts`, `src/storage/severity_memory.ts`): чисте правило за подіями й пам'ять.
5. **Щоденне оновлення** (`src/jobs/orphan-severity.ts`, `src/index.ts`) і мітки нового issue (`src/jobs/orphan-triage.ts`).
6. **Статус і документи**: рядок тріажу, 🟡 під «Сироти», `spec.md`, `docs/issue-severity.md`, інструкція агента.

Перевірка — розділ «Перевірка» спеки: кожен рядок обох переліків оновлення, послідовності власника й обриви — окремі
тести в `src/jobs/orphan-severity.test.ts`.

# План: рядок «Деплой» у щоденному статусі

Спека: `docs/superpowers/specs/2026-12/2026-12-23-daily-status-deploy-row-design.md` (затверджено 2026-12-23).
Один PR, чотири задачі, усі інлайн; обв'язки після ядра немає.

1. **Версія прода.** `src/data-agent/revision.ts` → `src/release/deployed-revision.ts` (з тестом і всіма
   імпортами), `deployedCommit(releaseSha, distDir)`; `src/index.ts` читає її раз на старті.
2. **Читач GitHub** `src/jobs/deploy-state.ts` і перелік шляхів `src/domain/status/ships.ts`. Тести на
   підставному `fetch`, зокрема реплей 23.12 09:00; перелік звірено з `deploy/rsync-filter`.
3. **Правила й вивід.** `src/domain/status/deploy.ts`, пороги, підсистема `deploy`, новий текст футера,
   підключення в `dailyStatus` паралельно з `readAgentActivity`.
4. **`spec.md`** — рядок `dailyStatus`.

Далі: повний гейт, прогін читача на живому GitHub, перехресне рев'ю, PR без `[deploy:hold]`.

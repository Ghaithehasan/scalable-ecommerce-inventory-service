# Local integration status — 18 November 2026

The Main API working files combine `feature/queues-and-realtime` (`95d0496`)
with the previously unpushed replica and order-benchmark work. Both local
repositories are on `integration/queues-realtime-local-20261118`.

Main's merge has no unresolved conflicts. The final merge commit is still
pending; additional test/benchmark/doc edits must be staged before that commit.
Inventory's new combined Compose changes also await their final commit. No push
was performed. The original local work is saved in checkpoint commits `c203377`
(Main) and `ff41360` (Inventory), plus backups in
`../.tmp/integration-20261118/original`.

Fetching Inventory found no remote changes: its remote Main was still `a6010b7`.
The new Inventory edits here integrate the local queue/mail worker into the
combined Compose stack; they did not come from Abd's branch.

## Executed validation

- Main API: 113 tests across six suites passed; five benchmark contract tests passed.
- TypeScript no-emit validation passed; Main and Inventory builds passed.
- The Main Docker image built successfully after retrying a transient network error.
- Both the normal and performance-overlay Compose configurations validated.
- All eight long-running local services started: API, Inventory, Primary, Replica,
  Redis, RabbitMQ, Mailpit and worker. Existing DB volumes were retained.
- A live local check verified authenticated Socket.IO rooms, invalid-token
  rejection, dashboard order creation, owner status updates and customer isolation.
- A real order confirmation was delivered through RabbitMQ and the worker into
  the local Mailpit inbox. The queue had one consumer and no pending/retry/DLQ jobs.
- Category ETags returned 200 then bodyless 304; order pagination and live stock
  remained correct.
- The smoke order `502717` (`ORD-20261118-7YYMFD`) was cancelled after verification,
  restoring the reserved unit. Its cancelled audit/history remains in Main.
- Replica validation selected the standby, confirmed 500,717 orders on both
  servers, and rejected a standby write with PostgreSQL code `25006`.
- The original ignored `.env` files were preserved. Azure and k6 were not run.

Raw local smoke result: `../.tmp/integration-20261118/live-verification.json`.
Main's `docs/local-integration.md` documents startup, demo ports and inherited
notification-delivery limitations that remain follow-up work before production.

## Start or check the local application

From this Inventory repository:

```powershell
docker compose -f compose.local.yaml up -d --build --wait
docker compose -f compose.local.yaml ps
```

API: `http://127.0.0.1:3000`; Mailpit: `http://127.0.0.1:8025`;
RabbitMQ UI: `http://127.0.0.1:15672` (local demo `ecommerce` / `local-demo-only`).
The final commit and transfer to `main` must be completed locally before the
user's later push, in both repositories. Do not push the unchanged old `main`
branch while the combined work is still on the integration branch.

# Spike SP-1: durable execution with CAP's event queue on PostgreSQL

Throwaway code. It answers one question of the architecture: can ECF's run engine rest on CAP's
persistent event queue and scheduled tasks when two instances share one database and one of them dies?

Run on 2026-11-28 with `@sap/cds` 10.2.2, `@cap-js/postgres` 3.1.3, PostgreSQL 16, Node 26.
The result is recorded in `docs/architecture.md`, section 12.2.

## What it does

- `db/schema.cds`: `Effects` (one row per run and step, must exist exactly once), `Attempts` (one row
  per handler invocation, written in its own transaction), `Ticks` (one row per run of the scheduled task).
- `srv/engine.js`: `start` enqueues the first step of each run; the `step` handler sleeps, writes the
  effect and enqueues the next step in the same transaction; `tick` is the scheduled task.
- `server.js`: every instance asks for the same named scheduled task at start-up.

## How to repeat it

    docker run -d --name ecf-sp1-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5433:5432 postgres:16
    npm install && node deploy.js
    INSTANCE=A PORT=4004 npx cds-serve all &
    INSTANCE=B PORT=4005 npx cds-serve all &
    curl -X POST localhost:4004/odata/v4/engine/start -H 'content-type: application/json' \
      -d '{"prefix":"s2","runs":10,"steps":4,"slowMs":2000}'
    # kill -9 instance A after three seconds, then watch sp1_effects, sp1_attempts and cds_outbox_messages

The database password in `package.json` is the default of that local container and nothing else.

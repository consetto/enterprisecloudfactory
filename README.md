# Enterprise Cloud Factory

An open-source software factory for SAP and non-SAP development. It takes work items from SAP Cloud
ALM, runs them through a configurable process of AI steps, automated checks and human approvals,
keeps all code in git, and reports the result back to Cloud ALM.

Status: requirements and architecture are written, three design spikes have run, and the build of the
first milestone has started with the foundation: the workspace, its quality gates, and the audit
record of the core domain.

- [Requirements](docs/requirements.md)
- [Architecture and design of the first milestone](docs/architecture.md)
- [Earlier research notes](docs/research-software-factory.md)

## Working on it

Node.js 24 or newer.

    npm install
    npm run check     # lint, type check, tests

| Path            | Content                                                         |
| --------------- | --------------------------------------------------------------- |
| `packages/core` | Core domain in plain TypeScript, without CAP or vendor packages |
| `db`            | Data model in CDS                                               |
| `spikes`        | Throwaway code of the design spikes, kept as evidence           |
| `docs`          | Requirements and architecture                                   |

Licensed under Apache-2.0. Enterprise Cloud Factory is not an SAP product.

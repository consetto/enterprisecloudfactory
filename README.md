# Enterprise Cloud Factory

An open-source software factory for SAP and non-SAP development. It takes work items from SAP Cloud
ALM, runs them through a configurable process of AI steps, automated checks and human approvals,
keeps all code in git, and reports the result back to Cloud ALM.

Status: requirements and architecture are written, three design spikes have run, and the build of the
first milestone has started with the foundation: the workspace and its quality gates, the backend
skeleton on PostgreSQL, the audit record, and the reading of work items from Cloud ALM.

- [Requirements](docs/requirements.md)
- [Architecture and design of the first milestone](docs/architecture.md)
- [Earlier research notes](docs/research-software-factory.md)

## Working on it

Node.js 24 or newer, and Docker for the local PostgreSQL.

    npm install
    npm run db:up      # PostgreSQL in a container, reachable from this machine only
    npm run check      # lint, type check, unit tests, integration tests

    npm run db:deploy  # create or update the schema of the local database
    npm start          # the backend on http://localhost:4004

The backend runs its TypeScript sources directly; there is no build step during development. In
development and in tests, users are mocked: `viewer`, `contributor`, `approver`, `process-owner`,
`administrator` and `auditor`, each with the role of that name and an empty password. Integration
tests run against PostgreSQL only, each test file in a database schema of its own.

To let the local backend read a Cloud ALM tenant, start it with the credentials of an API service
instance in the environment, and connect a project as the mocked administrator:

    node --env-file=/path/to/env-file node_modules/@sap/cds/bin/serve.js
    curl -u administrator: -H 'content-type: application/json' \
      -d '{"projectId":"<id of the Cloud ALM project>"}' \
      http://localhost:4004/odata/v4/admin/connectProject

The work items of the project are then read once a minute. `/odata/v4/admin/ReadingStatus` shows
how far the reading has come. Without credentials the backend starts and reads nothing.

Contract tests check what ECF relies on in the Cloud ALM interfaces against a real tenant. They
only read, and are skipped unless a tenant is configured:

    ECF_CONTRACT_ENV_FILE=/path/to/env-file npm run test:contract

The file sets `CALM_TENANT`, `CALM_REGION`, `CALM_CLIENT_ID` and `CALM_CLIENT_SECRET`. Use a test
tenant, and never commit the file.

`/health` says that the process lives, `/ready` that it can work: the database answers and is
deployed completely. Both answer without sign-in and without detail.

| Path                         | Content                                                             |
| ---------------------------- | ------------------------------------------------------------------- |
| `packages/core`              | Core domain in plain TypeScript, without CAP or vendor packages     |
| `packages/adapter-cloud-alm` | Connection to SAP Cloud ALM, on the client shared with calmcp       |
| `db`                         | Data model in CDS, database deployment, PostgreSQL-specific objects |
| `srv`                        | Backend: CAP services and their handlers                            |
| `test`                       | Unit tests of the model and integration tests of the backend        |
| `dev`                        | Local development environment                                       |
| `xs-security.json`           | Roles as XSUAA delivers them; kept equal to the core by a test      |
| `spikes`                     | Throwaway code of the design spikes, kept as evidence               |
| `docs`                       | Requirements and architecture                                       |

Licensed under Apache-2.0. Enterprise Cloud Factory is not an SAP product.

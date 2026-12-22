# Working on ECF

For people who change ECF itself. To connect a running ECF to your systems, see
[setup](setup.md).

## Run it locally

Node.js 24 or newer, and Docker for the local PostgreSQL.

    npm install
    npm run db:up      # PostgreSQL in a container, reachable from this machine only
    npm run check      # lint, type check, unit tests, integration tests

    npm run db:deploy  # create or update the schema of the local database
    npm start          # the backend on http://localhost:4004

    npm run ui:build   # the web UI, then on http://localhost:4004/ui/
    npm run test:ui    # the UI in Chrome against the backend (needs Chrome and the internet)
    npm run test:kill  # a whole run, with the backend killed at every point of it (a quarter of an hour)

To look at the UI as one of the mocked users without the browser asking for a sign-in:

    node dev/ui-as.mjs developer 4010   # then http://localhost:4010/ui/

The backend runs its TypeScript sources directly; there is no build step during development. In
development and in tests, users are mocked: `viewer`, `requirement-engineer`, `developer`, `reviewer`, `process-admin`,
`system-admin` and `auditor`, each with the role of that name and an empty password. With these
users the backend answers only requests from the machine it runs on, and none that a proxy passed
on; `ECF_DEVELOPMENT_SIGN_IN=network` opens it for a development container. Integration
tests run against PostgreSQL only, each test file in a database schema of its own.

## Health

`/health` says that the process lives, `/ready` that it can work: the database answers and is
deployed completely. Both answer without sign-in and without detail.

## Contract tests

Contract tests check what ECF relies on in the Cloud ALM interfaces against a real tenant. They
only read, and are skipped unless a tenant is configured:

    ECF_CONTRACT_ENV_FILE=/path/to/env-file npm run test:contract

The file sets `CALM_TENANT`, `CALM_REGION`, `CALM_CLIENT_ID` and `CALM_CLIENT_SECRET`. Use a test
tenant, and never commit the file.

The contract tests of the deployment check what ECF relies on in ARC-1 and the SAP system behind
it. They write: they create, change and delete classes named `ZCL_ECF_C_*` in the package they
are given. Run them after every change of the version of ARC-1:

    ECF_CONTRACT_ARC1_ENV_FILE=/path/to/arc1-env-file ECF_CONTRACT_ARC1_SYSTEM=<NAME> \
      ECF_CONTRACT_ARC1_PACKAGE='<test package>' npm run test:contract

With `ECF_CONTRACT_ARC1_TRANSPORT_PACKAGE='<package that records changes>'` the cases with a
transport request run as well. The first run creates a request and prints its number; give it to
later runs as `ECF_CONTRACT_ARC1_TRANSPORT`, because the request goes on holding the test classes
until it is released.

The contract tests against GitHub check what ECF relies on there, as the App. They write: a
branch named `ecf-test/…`, commits on it, a pull request with a comment, a check and a status,
and they close and delete all of it again:

    ECF_CONTRACT_GITHUB_ENV_FILE=/path/to/github-env-file \
      ECF_CONTRACT_GITHUB_REPOSITORY=owner/name npm run test:contract

With `ECF_CONTRACT_GITHUB_PIPELINE` set to the file name of a workflow on the default branch that
can be started by hand without inputs, they also start that workflow once and read its run.

## The end-to-end run

The end-to-end run (`dev/end-to-end.ts`) carries one requirement through the delivered template
`abap-feature` on real systems, and plays the people: it writes the requirement into Cloud ALM and
sets it to "Ready for Approval", approves it there, starts the stages a developer starts,
approves and merges the two pull requests, and at the end checks what the run left behind in ECF,
Cloud ALM, GitHub and the SAP system. It needs a running backend with all its connections (Cloud
ALM with writing, the GitHub App, a model key, ARC-1 with the development system), a connected
project with repository and development system, and the `gh` command signed in as a person ECF
knows as a reviewer:

    node --env-file=/path/to/cloud-alm-env --env-file=/path/to/arc1-env \
      dev/end-to-end.ts --approve

Without `--approve` it prints the address of each pull request and waits for a person. With
`--check <run id>` it starts nothing and checks again what an earlier run left behind. Every run
costs money, four tasks for a model, and takes about 20 minutes. It leaves a requirement and a
feature in Cloud ALM, two merged pull requests, and a class `ZCL_ECF_E2E_…` on a transport request
in the development system. It acts in ECF as the users of the development profile: use it against
a test installation only.

## What is where

| Path                         | Content                                                                   |
| ---------------------------- | ------------------------------------------------------------------------- |
| `packages/core`              | Core domain in plain TypeScript, without CAP or vendor packages           |
| `packages/template-schema`   | Published schema of process templates, and the reader of their files      |
| `packages/adapter-cloud-alm` | Connection to SAP Cloud ALM, on the client shared with calmcp             |
| `packages/adapter-claude`    | Connection to the Claude API, for agent steps that read and write text    |
| `packages/adapter-arc1`      | Connection to ARC-1: agents read an SAP ABAP system, deployments write    |
| `packages/abapgit`           | Reader of repositories in abapGit format, and what is written for them    |
| `packages/abap-deploy`       | Deployment of ABAP: plan, deployment, and the port to the system          |
| `packages/abap-checks`       | Checks of ABAP that need no system: abaplint on the files of a commit     |
| `packages/step-runner`       | The programs of the CI jobs: the agent step and the unit tests; only Node |
| `app/ecf`                    | The web UI: Fiori elements for OData V4 in TypeScript, and the diff view  |
| `runner`                     | What a repository needs for agent jobs: the workflows, per CI system      |
| `db`                         | Data model in CDS, database deployment, PostgreSQL-specific objects       |
| `srv`                        | Backend: CAP services and their handlers                                  |
| `templates`                  | Process templates delivered with ECF                                      |
| `test`                       | Unit tests of the model and integration tests of the backend              |
| `dev`                        | Local development environment, and the deployment from folders            |
| `xs-security.json`           | Roles as XSUAA delivers them; kept equal to the core by a test            |
| `spikes`                     | Throwaway code of the design spikes, kept as evidence                     |
| `docs`                       | Requirements and architecture                                             |

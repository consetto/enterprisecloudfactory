# Working on ECF

For people who change ECF itself. To connect a running ECF to your systems, see
[setup](setup.md).

## Run it locally

Node.js 24 or 26, and Docker for the local PostgreSQL.

    npm install
    npm run db:up      # PostgreSQL in a container, reachable from this machine only
    npm run check      # lint, type check, unit tests, integration tests

    npm run db:deploy  # create or update the schema of the local database
    npm start          # the backend on http://localhost:4004

    npm run ui:build   # the web UI, then on http://localhost:4004/ui/
    npm run test:ui    # the UI in Chrome against the backend (needs Chrome and the internet)
    npm run test:kill  # a whole run, with the backend killed at every point of it (a quarter of an hour)

The parts of `npm run check` by themselves, and the rest of the scripts:

| Script | What it does |
| --- | --- |
| `npm run lint` | Biome: checks format and rules, changes nothing |
| `npm run format` | Biome: the same, and writes what it can correct |
| `npm run typecheck` | The TypeScript compiler over every package, the backend and the UI |
| `npm test` | The unit tests: the packages and `test/unit` |
| `npm run test:integration` | The integration tests of the backend; they need the local PostgreSQL |
| `npm run test:contract` | The contract tests against real systems (below); skipped without configuration |
| `npm run db:down` | Stops and removes the container of the local PostgreSQL |
| `npm run ui:archive` | Builds the UI and packs it for the deployment on SAP BTP; `mbt build` calls it |

`ECF_KILL_ONLY`, `ECF_KILL_EVERY` and `ECF_KILL_PARALLEL` narrow or speed up the kill test; the
head of `test/kill/kill.test.ts` says how. The backends it starts reach the test process through
a Unix socket in a folder of the temp folder, so the kill test runs on macOS and Linux, and on
Windows only under WSL. A backend ends by itself when the test process is ended, so that none
is left behind by a test that was broken off. The output names the points of a run that were
not reached and so not killed at ("Not reached, so not killed there …"), and how many runs were
killed around what. Run by an AI agent, Vitest reports in a short form that leaves out what
passing tests print: `npm run test:kill -- --reporter=default` shows these lines there.

In the kill test the adapters of a backend are stand-ins that pass every call on to the test
process (`test/kill/instance.ts`). A stand-in answers every name with a function, so a property
of a port that is no method has to be given to its stand-in there by hand; without it the kill
test fails with "not representable in JSON: function".

The integration tests and the kill test each work in database schemas of their own
(`ecf_test_…`, `ecf_kill_…`). A schema that a test left behind, because it was broken off, is
dropped at the next start when it is older than an hour. The integration tests run at most four
files at a time, however many cores the machine has, and in a run of all projects after those
that need no database. They start without the connections of the shell: the variables
`ANTHROPIC_API_KEY`, `ANTHROPIC_WORKSPACE_ID`, `ECF_DEVELOPMENT_SIGN_IN`, `VCAP_SERVICES` and
those that begin with `CALM_`, `ECF_GITHUB_`, `ECF_ARC1_` or `ECF_SYSTEM_ROLE_` are taken out
of the environment of the tests, so that a test never reaches a real service because a shell
was prepared for one.

`npm run ui:build` writes the UI as one bundle, `Component-preload.js`, which also holds the
frame of the page; `index.html` loads it itself. What of the UI needs no browser is tested by
`npm test`, in `test/unit/ui-*.test.ts`: the modules that call the backend, the helpers, and
that every text the UI names is defined and none is unused.

To look at the UI as one of the mocked users without the browser asking for a sign-in:

    node dev/ui-as.mjs developer 4010   # then http://localhost:4010/ui/

It stands in front of the backend on port 4004; `ECF_BACKEND_PORT` names another port.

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

A contract test whose service is not configured is skipped, which a run that was meant to test
does not show. With `ECF_CONTRACT_REQUIRED=1` each of the three files, for Cloud ALM, ARC-1 and
GitHub, fails instead when its service is not configured.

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
can be started by hand without inputs, they also start that workflow once and read its run. With
`ECF_CONTRACT_GITHUB_REVIEWED_PULL` set to the number of a pull request of the repository that a
person reviewed with words, in the review and at a line of a file, they also read what that
person wrote: the App cannot review a pull request it opened, so the tests write no review.
With `ECF_CONTRACT_GITHUB_DISMISSED_PULL` set to the number of a pull request in which a person
gave a review that was dismissed afterwards, they also read how GitHub lists that review: ECF
relies on the dismissal being marked on the review itself.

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
`--check <run id>` it starts nothing and checks again what an earlier run left behind.
`--backend <url>` names a backend elsewhere than `http://localhost:4004`, `--project <id>` the
Cloud ALM project where more than one is connected, `--read-through <name>` the name under which
the script knows the development system at ARC-1 where it differs from the name in ECF, and
`--minutes <n>` how long the run may take (60 when not given). Every run costs money, four tasks
for a model, and takes 10 to 20 minutes. It leaves a requirement and a
feature in Cloud ALM, two merged pull requests, and a class `ZCL_ECF_E2E_…` on a transport request
in the development system. It acts in ECF as the users of the development profile: use it against
a test installation only.

## The deployment from folders

`dev/deploy.ts` deploys the difference between two folders of abapGit files to a configured SAP
system; [setup](setup.md#keys-for-deployment-and-a-deployment-from-folders) shows the call and
the options for transport requests and packages. Beside them: `--atc` runs the ATC as well, and
`--atc-variant <variant>` runs it with that check variant; `--trace` writes every operation on
the system and how it ended to the error output, without sources. The command ends with 0 when
the system is as the files say, with 1 when the deployment was refused or failed, and with 2 when
it was called wrongly.

## What is where

| Path                         | Content                                                                   |
| ---------------------------- | ------------------------------------------------------------------------- |
| `packages/core`              | Core domain in plain TypeScript, without CAP or vendor packages           |
| `packages/template-schema`   | Published schema of process templates, and the reader of their files      |
| `packages/adapter-cloud-alm` | Connection to SAP Cloud ALM, on the client shared with calmcp             |
| `packages/adapter-claude`    | Connection to the Claude API, for agent steps that read and write text    |
| `packages/adapter-arc1`      | Connection to ARC-1: agents read an SAP ABAP system, deployments write    |
| `packages/adapter-github`    | Connection to GitHub as a GitHub App: repositories, pull requests, checks |
| `packages/abapgit`           | Reader of repositories in abapGit format, and what is written for them    |
| `packages/abap-deploy`       | Deployment of ABAP: plan, deployment, and the port to the system          |
| `packages/abap-checks`       | Checks of ABAP that need no system: abaplint on the files of a commit     |
| `packages/step-runner`       | The programs of the CI jobs: the agent step and the unit tests; only Node |
| `app/ecf`                    | The web UI: Fiori elements for OData V4 in TypeScript, and the diff view  |
| `runner`                     | What a repository needs for agent jobs: the workflows, per CI system      |
| `db`                         | Data model in CDS, database deployment, PostgreSQL-specific objects       |
| `srv`                        | Backend: CAP services and their handlers                                  |
| `templates`                  | Process templates delivered with ECF                                      |
| `test`                       | Tests of the backend: unit, integration, UI, kill, and the security list  |
| `dev`                        | Local database, the deployment from folders, and the end-to-end run       |
| `deploy`, `mta.yaml`         | Deployment on SAP BTP: descriptor, application router, extension example  |
| `xs-security.json`           | Roles as XSUAA delivers them; kept equal to the core by a test            |
| `spikes`                     | Throwaway code of the design spikes, kept as evidence                     |
| `docs`                       | Requirements, architecture, and the guides for setup and installation     |

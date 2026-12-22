# Enterprise Cloud Factory

An open-source software factory for SAP and non-SAP development. It takes work items from SAP Cloud
ALM, runs them through a configurable process of AI steps, automated checks and human approvals,
keeps all code in git, and reports the result back to Cloud ALM.

Status: requirements and architecture are written, three design spikes have run, and the build of the
first milestone is under way. Built so far: the workspace and its quality gates, the backend on
PostgreSQL, the audit record, the reading of work items from Cloud ALM, process templates with the
engine that runs them, the review of a requirement by an AI agent, written back to Cloud ALM, the
work with GitHub as an App, the AI review of a pull request, the deployment of ABAP to a system
with its checks, the generation of code by an AI agent in a job of the repository's pipeline,
the draft of a technical design by an agent, approved as a pull request, and the checks that need
no SAP system: abaplint, and the unit tests as far as they run without one. The template
`abap-feature` joins them into one chain from requirement to code, with the feature in Cloud ALM
the run works for. A web UI shows what waits for a person, each run with its steps and results,
and the change of a run with the findings at their lines.

On the roadmap: we want to integrate with SAP Joule Studio as soon as it is possible, so that agents
a customer builds there can take over steps of a process that read and write text, such as the
review of a requirement or of a design. This is not part of release 1, and it depends on what SAP
makes available for calling these agents from outside ([requirements](docs/requirements.md), D23).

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

To let the local backend read a Cloud ALM tenant, start it with the credentials of an API service
instance in the environment, and connect a project as the mocked system admin:

    node --env-file=/path/to/env-file node_modules/@sap/cds/bin/serve.js
    curl -u system admin: -H 'content-type: application/json' \
      -d '{"projectId":"<id of the Cloud ALM project>"}' \
      http://localhost:4004/odata/v4/admin/connectProject

The work items of the project are then read once a minute. `/odata/v4/admin/ReadingStatus` shows
how far the reading has come. Without credentials the backend starts and reads nothing.

A process template says what ECF does with a work item. `templates/` holds one folder per
template; the format is described in `packages/template-schema/template.schema.json`, and
[section 7.7 of the architecture](docs/architecture.md) explains it. To follow the requirements of
the connected project from "Ready for Approval" to their approval in Cloud ALM, check the smallest
template and put it in use as the mocked process admin:

    curl -u process-admin: -H 'content-type: application/json' \
      -d '{"template":"approval-only"}' http://localhost:4004/odata/v4/template/check
    curl -u process-admin: -H 'content-type: application/json' \
      -d '{"project":"<id of the Cloud ALM project>","template":"approval-only"}' \
      http://localhost:4004/odata/v4/template/activate

From then on a requirement that is set to "Ready for Approval" starts a run, and its approval or
rejection in Cloud ALM ends it. `/odata/v4/run/Runs` shows the runs, with their stages, steps,
history and decisions; a developer pauses, resumes, cancels and retries there.
`/odata/v4/admin/QueueMessages` shows what the queue behind the scheduled work is doing.

The template `requirement-review` has an AI agent review each such requirement first and writes
the review to the requirement as a comment, with a link to the run and the tag `ECF`. It needs a
key for the Claude API in the environment, and ECF must be allowed to write to Cloud ALM:

    CDS_CONFIG='{"ecf":{"cloudAlm":{"write":true},"publicUrl":"http://localhost:4004"}}' \
      node --env-file=/path/to/calm-env-file --env-file=/path/to/model-env-file \
      node_modules/@sap/cds/bin/serve.js

The second file sets `ANTHROPIC_API_KEY`, a key of the organisation, and `ANTHROPIC_WORKSPACE_ID`
when the key is not tied to one workspace. Model, prices and the
address of the interface are settings under `ecf.agents.claude`. What the agent is told is in the
files of the template: adapt `knowledge/system-context.md` to your landscape before you rely on a
review. `/odata/v4/run/AgentCalls` shows every call with its tokens and ECF's estimate of the
cost; a system admin stops all agent steps with `/odata/v4/admin/stopAgents`.

The reviewer can also look things up in the SAP system the project is about, read-only, through
an [ARC-1](https://github.com/arc-mcp/arc-1) server. Give the backend the address of ARC-1 and a
key whose profile there only reads, as `ECF_ARC1_URL_<NAME>` and `ECF_ARC1_KEY_<NAME>`, name the
system for the project (`/odata/v4/admin/Projects('<id>')/nameSapSystem`), and keep the line
`sapSystem: read` on the step in the template. `/odata/v4/run/AgentCalls?$expand=toolCalls` shows
every lookup that was made.

ECF works with repositories at GitHub as a GitHub App. `ECF_GITHUB_APP_ID` is the client id or
the App id, `ECF_GITHUB_APP_KEY_FILE` the path of the private key (or `ECF_GITHUB_APP_KEY` the
key itself). The App needs these repository permissions: contents, pull requests, checks, commit
statuses and actions read and write; administration and metadata read; none for workflows. A
system admin connects the repository of a project (`/odata/v4/admin`, action `connectRepository`
of a project) and maps the GitHub accounts of reviewers to persons of ECF (`mapGitAccount`). ECF
reads the pull requests its runs wait for every minute. With `ECF_GITHUB_WEBHOOK_SECRET` set and
the address `/webhooks/github` reachable for GitHub, a delivery makes ECF read at once. A project
keeps its process templates under `.ecf/templates/` in its repository.

The template `code-review` has an AI agent review the pull request with the change for a
requirement. It needs the GitHub App, the repository of the project, and the key for the Claude
API. Add the tag `ecf-code-review` to the requirement, or start the run by hand
(`/odata/v4/run/start`). ECF attaches the open pull request that names the requirement by its
display id in its branch or its title, as in `feature/3-103-overview`. Any other one a developer
attaches, in the page of the run or with a call:

    curl -u developer: -H 'content-type: application/json' -d '{"number":<pull request>}' \
      "http://localhost:4004/odata/v4/run/Runs(<run id>)/attachPullRequest"

The review appears in the pull request as a check named "ECF code review" with the findings at
their lines, and as one comment that ECF keeps up to date. Errors block: the run then waits for a
commit that resolves them and reviews again. With `sapSystem: read` on the step, ECF also compares
the changed objects with the SAP system and reports what was changed there directly. A project
whose pull requests go to another branch than the default one names it when the repository is
connected (`connectRepository` with `branch`). `/odata/v4/run/Artifacts` holds every review, and
`/odata/v4/run/PullRequests` the commit the last one judged.

The template `abap-change` adds the SAP system to that: after people approved and merged the pull
request, ECF brings the approved commit into the development system of the project through ARC-1,
on a transport request, and runs syntax check and unit tests there. Code reaches the development
system only after its approval; a project with a sandbox can add the same checks there before
the approval (the place is marked in the template). The result is a second check on the commit,
"ECF system check". It needs:

- a key for deployment at ARC-1 and the role of each system (next paragraph);
- the development system of the project, named by a system admin: `nameSapSystem` with `role`
  `development`, and `sandbox` for a sandbox where the project has one;
- the manifest `.ecf/manifest.yaml` on the governing branch of the repository, which names the
  package of the repository (architecture, section 7.11).

A step that deploys to the development system lists the statuses of the work item that allow it,
and says where the transport request comes from: ECF creates one for the work item
(`transport: ecf`), or a developer names the one Cloud ALM created for the feature
(`/odata/v4/run/Runs(<run id>)/nameTransport`). `/odata/v4/run/Deployments` holds every
deployment with its report, `/odata/v4/run/DeployedObjects` what each run left in which system.

The template `abap-generate` puts an AI agent in front of that: the agent writes the change for
the requirement, ECF commits it on a branch `ecf/<display id>-<title>` and opens the pull
request; the review, the approval and the deployment of the approved commit follow. What the
review or the development system does not accept goes back to the agent with the findings. The agent works in a job of the repository's pipeline, not in the
backend. It needs, beside what `abap-change` needs:

- the two workflows and the step program of `runner/github` in the repository, on its default
  branch, and the model key as a secret of its Actions (`runner/github/README.md`);
- a developer who starts the first stage and answers for the change:

      curl -u developer: -H 'content-type: application/json' -d '{}' \
        "http://localhost:4004/odata/v4/run/Runs(<run id>)/startStage"
The template `abap-feature` is the whole chain: the review of the requirement with its approval
in Cloud ALM, the design, the code, its review, the sandbox check and the approval. An agent in
the backend drafts the design, reading the repository and the SAP system; ECF commits it as
`docs/design/<display id>.md` and opens a pull request for it. Merging that pull request approves
the design, and the code is then written to it, in a pull request of its own: a run has one pull
request at a time. Between design and code ECF settles the feature in Cloud ALM the run works
for: the one a person linked to the requirement, or a new one it creates and links; with several
linked features a developer names one (`nameFeature`). The feature gets the pull requests as
links and is set to "in implementation" once code of the run is on a transport request
(`/odata/v4/run/Features`). A developer starts the design stage and the implementation stage
(`startStage`). `/odata/v4/run/PastPullRequests` holds the pull requests a run has behind it
(architecture, section 7.13).

ECF reads the job every 20 seconds (`ecf.git.readJobsEvery`). `ecf.runner` names the model the
agent is started with (`model`, `claude-sonnet-5-5` when not set), the files of the two workflows
(`pipeline`, `agentPipeline`) and, optionally, the commit of the agent workflow this installation
expects (`commit`). `/odata/v4/run/RunnerJobs` holds every job with the address of its run at
GitHub, `/odata/v4/run/Artifacts` the record of every generated change, and for a run of the
agent that returned none, what it left behind (architecture, section 7.12).

ECF deploys ABAP through the same ARC-1 server, with a second key whose profile there may write
to the packages of the project: `ECF_ARC1_DEPLOY_KEY_<NAME>`, and `ECF_SYSTEM_ROLE_<NAME>` with
`sandbox` or `development`. A system without a role is no target. Until revisions come from the
git provider, a deployment is run from folders of abapGit files:

    node --env-file=/path/to/arc1-env-file dev/deploy.ts --system <NAME> \
      --root-package '<package>' --head <folder> [--base <folder>] [--plan]

It writes the objects that differ between the two folders, activates them together, reads back
that they are active as written, runs the syntax check and the unit tests, and prints the report.
`--plan` shows what would be written and touches nothing.

A package that records changes needs a transport request: `--transport <request>`, or
`--new-request '<description>'` to create one first. A deployment without one is refused before
anything is written. `--software-component <name>` and `--transport-layer <layer>` say how the
packages are set up that the deployment creates; without them a new package is a local one. At
ARC-1, limit the key for deployment to the root package with its sub-packages (`ZPROJECT/**`) and
allow it to write transport requests.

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

`/health` says that the process lives, `/ready` that it can work: the database answers and is
deployed completely. Both answer without sign-in and without detail.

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

Licensed under Apache-2.0. Enterprise Cloud Factory is not an SAP product.

# Enterprise Cloud Factory: Architecture and Design of the First Milestone

| | |
| --- | --- |
| Status | Draft 0.2. The points of section 11 were confirmed by the product owner on 2026-11-28. |
| Date | 2026-11-28 |
| Scope | The architecture of the whole product, and the detailed design of the first milestone (M1) inside it, with what was built of it and what trials showed, each under its date. |
| Basis | `requirements.md` draft 1.0 (38 decisions and 244 requirements on 2026-11-28, of which 117 belong to M1 in full and 24 in part; 77 decisions on 2026-12-26), the spike results in its section 11.1, and four fact-finding rounds of 2026-11-28 on CAP on BTP, GitHub, Claude Code in CI, and the projects calmcp and ARC-1 (sources in section 14). |
| Reading guide | Sections 1 to 9 describe the architecture that holds for all releases. Section 10 is the design of M1. Section 11 lists what the product owner has to confirm. Statements marked *unverified* were not confirmed in a primary source and are covered by a spike in section 12. |

## 1. Goals and quality drivers

ECF runs AI steps, checks and human approvals on work items from SAP Cloud ALM, keeps code in git,
and brings approved changes into SAP systems. The architecture is driven by five qualities, in this
order when they conflict:

| # | Quality | What it means here | Main requirements |
| --- | --- | --- | --- |
| 1 | Control | An agent can propose and never decide. Nothing reaches a protected branch, a Cloud ALM approval or an SAP system without a recorded human decision, even when the agent is misled by the text it reads. | GOV-03, GOV-09 to GOV-12, AI-06, AI-09, DEP-16 |
| 2 | Traceability | Every decision, artifact and agent call can be reconstructed later: who, when, on which revision, with which template, agent and model. | GOV-01, GOV-05, GOV-06, AI-08, RUN-03 |
| 3 | Reliability | A run survives restarts, redeployments and waits of days. No trigger is lost; nothing is done twice. | RUN-02, NFR-09, CALM-04 |
| 4 | Portability | The same product runs on BTP and in a plain container, with GitHub today and Forgejo or GitLab later, with Claude today and other agents later. | NFR-07, NFR-13, GIT-02, AI-01 |
| 5 | Operability | A customer's platform team can install, observe, upgrade and back up ECF with ordinary means. | NFR-12, NFR-19, NFR-20 |

## 2. Constraints

| Constraint | Source |
| --- | --- |
| SAP CAP application with a Fiori UI; open source under Apache-2.0; one installation per customer. | UI-01, D13, D14 |
| M1 runs on SAP BTP Cloud Foundry with XSUAA, against GitHub cloud and the ABAP system A4H. | D33 |
| Cloud ALM is read at intervals; its interfaces accept client credentials only and name no acting person. | D32, F8, section 11.1 |
| Text-only agent steps run in the backend; steps that touch code or an SAP system run in the customer's CI runner. The backend holds no SAP credentials. | D9, NFR-03 |
| ABAP code is written through ARC-1, which is a third-party project used unchanged; repositories are in complete abapGit format. | D7, D17, D28, D36 |
| The Cloud ALM client logic is shared with calmcp. | D17, NFR-15 |
| The owner's projects are TypeScript on Node.js with ESM, Biome, Vitest and npm. | calmcp conventions |

## 3. Solution strategy

Ten choices shape everything else. Each is recorded as a decision in section 9.

1. **A modular monolith with ports and adapters.** One backend process holds the domain (templates, runs, gates, audit) in a core that knows no vendor. Cloud ALM, git providers, agents, SAP deployment, secrets and identity are ports with exchangeable adapters. One installation per customer does not justify distributed services; clean module boundaries keep a later split possible.
2. **Durable execution on the database.** A run is rows in the database, not a process in memory. Every transition is one database transaction that changes the state and enqueues what has to happen next (transactional outbox). Workers pick the work up, are idempotent, and can die at any point.
3. **The agent proposes; a trusted step applies.** An agent job in the CI runner has no credential to push, to reach an SAP system or to call ECF with authority. It returns a patch and a structured result. ECF validates the patch against policy and commits it itself. This removes whole classes of attack instead of detecting them.
4. **Governing files come from a protected place.** Workflow definitions, check configuration, agent roles and templates are read from the protected branch or from a central repository pinned by commit, never from the branch a run works on.
5. **Separate jobs for separate trust.** The job that runs the agent has the model key and no SAP access. The job that deploys and checks has SAP access and no agent. They share nothing but files that ECF has validated.
6. **No long-lived shared secrets between CI and ECF.** A CI job proves who it is with the identity token its CI system issues for that job; ECF checks that token against the run it started.
7. **Cloud ALM is read, compared and written back through one shared client**, extracted from calmcp, so that its hard-won knowledge of the interfaces lives in one place.
8. **Process templates are data with a published schema.** A template is validated the same way in the customer's repository and in ECF, and a run is pinned to the template revision it started with.
9. **The audit record is ECF's own, append-only and tamper-evident.** Platform audit services are an additional sink, not the record.
10. **Platform services behind ports.** PostgreSQL, the secret store, the identity provider and telemetry export are chosen so that BTP and a plain container use the same code path with different configuration.

## 4. Context

```mermaid
flowchart LR
  subgraph People
    RO[Requirement owner]
    AR[Architect / reviewer]
    DEV[Developer]
    ADM[System admin / auditor]
  end
  ECF[[Enterprise Cloud Factory]]
  CALM[(SAP Cloud ALM)]
  GH[(GitHub: repositories, pull requests, Actions)]
  RUN[CI runner in the customer network]
  SAP[(SAP systems)]
  LLM[(Model endpoint)]
  IDP[(Identity provider)]

  RO & AR -->|work in| CALM
  AR & DEV -->|review and merge| GH
  People -->|sign in, work list, run and diff views| ECF
  ECF -->|read at intervals, write back| CALM
  ECF -->|API as GitHub App| GH
  GH -->|webhooks| ECF
  GH -->|jobs| RUN
  RUN -->|results, authenticated by job identity| ECF
  ECF -->|ARC-1 server of the customer| SAP
  RUN -->|agent calls| LLM
  ECF -->|text-only steps| LLM
  ECF -.->|sign-in| IDP
```

Trust zones and what crosses them:

| Zone | Contains | Holds which secrets | May initiate calls to |
| --- | --- | --- | --- |
| Z1 ECF backend | Domain, database, UI | Cloud ALM client, GitHub App key, model key for text steps, keys for ARC-1 (one that reads, one for deployment) | Cloud ALM, GitHub, model endpoint, identity provider, ARC-1 |
| Z2 Git provider | Repositories, pull requests, pipelines | Environment secrets for runner jobs | Z1 (webhooks), Z3 (jobs) |
| Z3a Runner, agent job | Checked-out code as data, agent | Model key only | Model endpoint; Z1 for reporting |
| Z3b ARC-1 server, operated by the customer | The connection to the SAP systems; the limits of each key | SAP credentials only | SAP systems |
| Z4 SAP systems | Sandbox, development | n/a | none |
| Z5 Model endpoint | Agent provider or the customer's gateway | n/a | none |

No zone outside Z1 can write to Cloud ALM or commit to git. No zone that runs an agent can change
an SAP system: the agent job of the runner reaches none, and an agent step in the backend reads
through ARC-1 with a key that reads only (AD-18). Deployment runs in the backend with a second key
and without an agent (section 7.5). ECF holds no credential of an SAP system in any zone.

## 5. Building blocks

### 5.1 Deployable units

```mermaid
flowchart TB
  subgraph BTP[SAP BTP Cloud Foundry, or a container platform]
    AR[Application router] --> SRV
    UI[Fiori UI, served from the HTML5 repository] --> AR
    SRV[ECF backend, CAP Node.js, 2+ instances]
    DB[(PostgreSQL)]
    SRV --- DB
    DEP[Database deployer, runs at deployment]
    DEP --- DB
  end
  subgraph Customer[Customer CI]
    WF[Central workflows repository, pinned by commit]
    IMG[ECF step runner image, pinned by digest]
  end
  SRV <--> GH[(GitHub)]
  GH --> WF --> IMG
```

| Unit | Technology | Scaling and state |
| --- | --- | --- |
| Backend | CAP Node.js 10 on Node 24, TypeScript (see AD-01) | Stateless processes, two or more instances; all state in PostgreSQL |
| Database | PostgreSQL, through `@cap-js/postgres` | One instance per installation; backups by the platform |
| Database deployer | CAP's generated deployer, automatic schema evolution for non-lossy changes | Runs once per deployment |
| Application router | Standalone SAP application router | Stateless; sign-in, sessions, CSRF protection, content security policy |
| UI | Fiori elements for OData V4 in TypeScript, with custom pages where needed | Static content |
| Step runner | A container image with the ECF step CLI, the pinned agent CLI and the offline check tools | Runs per job on the customer's runner; no state |
| ARC-1 server | ARC-1 at a pinned version, operated by the customer where it reaches the SAP systems; used unchanged (D17) | Holds the SAP credentials and the limits of ECF's keys; one address per system |
| Workflows | Reusable pipeline definitions in a central repository of the customer's organisation, pinned by commit | Versioned with the step runner image |

As built, the step runner is no image (section 11, point 65): two programs, the agent step and
the unit tests (`packages/step-runner`), which a repository holds beside its workflows under
`.github/ecf/`, with a lockfile for the tools each job installs. The workflows are delivered in
`runner/github` and lie in the repository of the project, or in one repository of the
organisation that the installation names (`ecf.runner.repository`); the caller pins the job by
commit.

**The deployment on BTP as built** (2026-12-11, work package 11; deployed for the first time on
2026-12-23, section 11, points 114 and 144). `mta.yaml` describes three modules and the services
they need; the installation guide is `docs/installation-btp.md`.

| Part | How it is built | Why so |
| --- | --- | --- |
| Backend, `ecf-srv` | The sources of the repository, run by Node.js as on a developer machine. The platform installs the dependencies when it stages the application. The packages of the repository are resolved from their sources by a small program loaded first (`srv/packages.ts`), not through `node_modules` | The build of Cloud Foundry moves `node_modules` away after installing, and the links of the package manager to the packages then point nowhere; copies in `node_modules` would not start, because Node.js does not run TypeScript from there |
| Database program | A task of the backend's own application, before the new version starts: `node db/deploy.ts`, the program the tests deploy with | No second application with the same code |
| Application router, `ecf-router` | `deploy/router`, outside the workspaces of the repository, with its own lock file | Its dependencies stay out of the backend |
| UI, `ecf-ui` | The built UI as one archive in the HTML5 application repository; the router serves it under `/ui/`, where the links of the backend point | Point 117 |
| Routes of the router | `/odata/` and `/runs/` to the backend with sign-in, `/odata/` also with the token against forged requests; `/webhooks/github` to the backend without sign-in; `/ui/` from the repository. The router sends the content security policy the backend sends locally | One address without sign-in, and a test keeps it at one |
| Connections | Services the installer creates and the deployment binds: `ecf-cloud-alm`, `ecf-github`, `ecf-model`. Every bound service with the tag `ecf-sap-system` is one SAP system; the installer binds these by hand and a deployment leaves them bound | Point 116. A system is added without a new deployment |
| Address | One host name on the shared domain, a parameter of the deployment. The backend is told the same address for the links it writes | The backend and the router would otherwise each need the other's address before it exists |
| Roles | One role collection per role, created by the deployment. All but the auditor's also carry the viewer's role | An auditor reads the record and nothing else |

Proven locally: the archive builds, and tests hold the descriptor and the routes of the router
against the backend's settings, the roles and the guide. The backend was unpacked from the
archive, installed as the build of Cloud Foundry installs it, and its `node_modules` moved away
as that build moves it: without the resolver it does not start (a package of the repository is
not found), with it the database program runs and the backend answers. The details of the
platform were checked against SAP's documentation and the sources of the build on 2026-12-11.
Not proven: anything that only a deployment shows, such as the sign-in through the router, the UI
from the repository, the task before the start, and the bindings.

Since proven, by the first installation on 2026-12-23 (section 11, point 144): the sign-in
through the router, the UI from the repository, the task before the start, and the bindings. A
requirement ran there from Cloud ALM to a transport request, and a tested feature was checked.
Not tried: the webhook, a system that needs no Cloud Connector, an update of a running
installation, and a deployment with two versions of the backend at once.

### 5.2 Modules of the backend

```mermaid
flowchart TB
  subgraph Inbound[Inbound adapters]
    OD[OData services for the UI]
    HK[Webhook endpoint]
    RC[Runner callback endpoint]
    SCH[Scheduled tasks]
  end
  subgraph Core[Core domain, no vendor imports]
    TPL[Template model and validator]
    ENG[Run engine: state machine, triggers, gates]
    POL[Policy: separation of duties, patch rules, budgets]
    AUD[Audit record]
    VIS[Visibility: what is written to work items]
  end
  subgraph Ports
    P1[WorkItemPort]
    P2[GitProviderPort]
    P3[AgentPort]
    P4[SecretPort]
    P5[IdentityPort]
    P6[ArtifactStorePort]
  end
  subgraph Outbound[Outbound adapters]
    A1[Cloud ALM client, shared with calmcp]
    A2[GitHub App adapter]
    A3[Claude Messages adapter for text steps]
    A4[Credential Store or environment]
    A5[XSUAA]
    A6[Database, later object store]
  end
  Inbound --> Core --> Ports --> Outbound
```

| Module | Responsibility | Does not |
| --- | --- | --- |
| Template model | Describe what a template can say; check a template that was read against the published schema for everything the schema cannot express (section 7.7); resolve layered configuration. | Execute anything, read files |
| Run engine | Decide what a run does next: a function from the template, the state of the run and one event to the new state, the steps to carry out and the lines of the history (section 7.7). | Call external systems, read a clock, store anything |
| Policy | Decide whether an action is allowed: who may start, who may approve, whether a patch may be applied, whether a budget is exceeded. | Hold state |
| Audit | Append events; chain them; export. | Update or delete |
| Visibility | Render activity entries, status entries and links in their fixed layouts. | Decide when to write |
| Work item port | Read changed work items, read one item, write fields, comments, links and documents, with conflict check and sanitised text. | Know about runs |
| Git provider port | Branches, commits, pull requests, diffs, pipeline trigger and read, protection rules, webhook normalisation, capabilities. | Know about Cloud ALM |
| Agent port | Run one agent step from its definition and return a validated result with usage. | Decide what happens next |

The core depends on ports only. An architecture test in the build fails when a core module imports
an adapter, CAP runtime types or a vendor SDK.

As built, the core has four ports: for work items (`WorkItemPort`), the git provider
(`GitProviderPort`), agents (`AgentPort`) and reading an SAP system (`SystemPort`, implemented by
`adapter-arc1`); the deployment has a port of its own in `packages/abap-deploy`
(`AbapSystemPort`). Secrets, identity and the artifact store are not behind ports of their own:
keys come from bound services or the environment, sign-in is CAP's, and artifacts are rows of the
database or files in git. No endpoint takes a report of a job: ECF fetches the result from the
git provider (section 7.12). What the backend puts in place at its start, and in which order, is
in `srv/start-up.ts` (section 7.1).

### 5.3 Step runner

The step runner is one command-line program in a container image. Each step is a subcommand with a
machine-readable definition (STEP-01). It detects the CI system through one internal interface
(STEP-02), runs without the backend being reachable, writes its result as files, and reports back in
a separate, repeatable action (STEP-03).

| Step | Trust class | Needs | Produces |
| --- | --- | --- | --- |
| `checkout` | Trusted | Read token for one repository | Code of the head commit as data; governing files from the protected ref |
| `offline-checks` | Untrusted | Nothing | The result of the unit tests. As built (section 7.15): abaplint runs in the backend, which executes nothing of the change; the unit tests run in a job that holds no secret |
| `agent` | Untrusted | Model key | A patch, a structured result, a transcript |
| `report` | Trusted | Job identity token | Upload of results to ECF |

"Untrusted" means: the step's output is treated as data from an unknown author. Only the `agent`
step is untrusted, and it is the only step that sees a model key. Deployment and the system checks
are no steps of the runner: they run in the backend (section 7.5), so that no job of a pipeline
holds access to an SAP system.

As built (sections 7.12 and 7.15), there are two programs and no image: `main.ts` for the agent
step and `check-main.ts` for the unit tests, each started by its workflow, which also does the
checkout. There is no `report` step: the job stores its result with the run of the pipeline, and
ECF fetches it from there and checks its digest, its commit and the pinned pipeline.

### 5.4 Source layout of ECF

The repository is `github.com/consetto/enterprisecloudfactory`. It is one repository with npm workspaces, following the conventions of calmcp (ESM, strict TypeScript,
Biome, Vitest, npm lock file):

| Path | Content |
| --- | --- |
| `srv/` | CAP services, handlers, inbound adapters |
| `db/` | Domain model in CDS |
| `app/ecf/` | The UI: Fiori elements in TypeScript, the page for the diff, the entry of the editor, and its build (section 7.16). `app/index.cds` adds how the services are shown |
| `packages/core/` | Core domain as plain TypeScript, no CAP imports |
| `packages/adapter-*/` | One package per outbound adapter: `adapter-cloud-alm`, `adapter-claude`, `adapter-arc1` |
| `packages/abapgit/` | Reads repositories in abapGit format and translates their objects into what is written (section 10.3) |
| `packages/adapter-github/` | Outbound adapter to GitHub, as a GitHub App: sign-in, repositories, pull requests, checks, deliveries (section 7.9). The only package that speaks to GitHub |
| `packages/abap-deploy/` | The deployment of ABAP: plan, the port to the system, and the deployment itself (section 7.5). No import of a tool; `adapter-arc1` implements its port |
| `packages/template-schema/` | JSON Schema of templates and step definitions, published for customers, and the reader that checks a template file against it |
| `packages/abap-checks/` | Checks of ABAP that need no system: abaplint on the files of a commit (section 7.15) |
| `packages/step-runner/` | The programs of the CI jobs: the agent step and the unit tests. No container image |
| `runner/github/` | What a repository needs for the jobs: the workflows, and the lockfiles of the tools they install |
| `templates/` | The delivered process templates |
| `deploy/`, `mta.yaml` | The deployment on SAP BTP: the descriptor, the application router, the example of an extension file |
| `dev/` | The local database, the deployment from folders, the end-to-end run |
| `test/` | Tests of the backend: unit, integration, UI, the kill test, the list of security tests |
| `spikes/` | Throwaway code of the design spikes, kept as evidence |
| `docs/` | Requirements, this document, and the guides for setup, development and installation on BTP |

The shared Cloud ALM client lives in the calmcp repository and is consumed as a versioned
dependency, the package `@consetto/calm-client`. In calmcp it is one folder that stands on its own
(`src/client`) and is compiled twice: into calmcp itself and into the package. calmcp's Docker
image, its MTA and its Desktop bundle therefore did not change. The package brings authentication
(client credentials, sandbox key, BTP Destination), one HTTP client per Cloud ALM service, OData
query building, the error types, the connection settings and the request budget. It reads only
unless the host switches creating and updating on, repeats no write, and follows no redirect.

Each version of the client is a tarball attached to a release of calmcp, tagged
`calm-client-v<version>`. ECF names that address as its dependency and its lock file pins the hash
of the file; publishing to npm can follow. In ECF one package, `packages/adapter-cloud-alm`, imports
the client, and a build check fails when any other code does. That package sets what is ECF's own:
its name in hints for operators, its share of the tenant's request limit (a fifth by default), and
reading only unless creating or changing is switched on. Contract tests in that package check the
interface behaviour ECF relies on against a real tenant; they only read and are skipped where no
tenant is configured, which includes the pipeline of the ECF repository.

## 6. Domain model

```mermaid
erDiagram
  Project ||--o{ TemplateActivation : uses
  TemplateRevision ||--o{ TemplateActivation : activated_as
  TemplateRevision ||--o{ TemplateFile : holds
  TemplateRevision ||--o{ Run : pins
  Project ||--o{ Run : has
  Run }o--|| WorkItemState : driven_by
  Run ||--o{ StageInstance : contains
  Run ||--o{ StepExecution : contains
  Run ||--o{ RunEvent : notes
  Run ||--o{ Decision : gated_by
  Run ||--o{ AgentInvocation : records
  AgentInvocation ||--o{ AgentToolCall : makes
  Run ||--o{ Artifact : keeps
  Run ||--o{ Publication : writes
  Run ||--o| RunPullRequest : has
  Run ||--o| RunFeature : works_for
  Run ||--o{ RunnerJob : starts
  Run ||--o{ Deployment : deploys
  Project ||--o{ ProjectTeamMember : reaches
  Project ||--o{ ProjectAccessOverride : grants_or_refuses
```

The table lists the entities as built (`db/schema.cds`, where each name is in the plural).

| Entity | Content | Notes |
| --- | --- | --- |
| Project | Cloud ALM project id and name, whether it is read, who connected it and when, its development system and its sandbox by name, its repository and governing branch, when its team was last read | One row per connected project. The repository is fields of the project: one repository per project (D28) |
| ProjectTeamMember | A person of the team of a project in Cloud ALM, by email address, as last read | Who is here reaches the project (NFR-01, D30) |
| ProjectAccessOverride | Project, person, `granted` or `refused`, who set it and when | The decision of a system admin beside or against the team (D30, D63) |
| GitAccount | Account id of the git provider, login, person of ECF, the roles a system admin confirmed, who mapped it and when | GOV-11. A review counts only from an account that is here |
| GitDelivery | Delivery id, event, received | A delivery that is sent again is recognised (NFR-05). Nothing of its content |
| ReadCursor | Per project and kind of work item: how far the reading has come, last attempt and success, failures in a row, last error | CALM-02. Also the lock of a read |
| WorkItemState | Kind, ids, type, last read fields, change time, hash, first and last seen; title, status, sub-status, approval state, priority and assignee as columns for the lists | Basis for transition detection (CALM-03) |
| WorkItemTransition | A change of a watched field that a read found: field, from, to, whether ECF's own, and what the run engine did with it | Rows are only added. What starts and approvals in Cloud ALM are matched against |
| ExpectedWrite | What ECF wrote to a work item and expects to read back: field, value, until when | A transition to exactly this value is ECF's own and starts nothing (CALM-08) |
| TemplateRevision | Source and location, version (the commit; for a folder the fingerprint of the template and its files), content as loaded and as read, schema version, notices | Immutable; only valid templates are stored |
| TemplateFile | A file the template refers to, such as a role text, as it was when the version was loaded | A run uses the files of its own version (GOV-09) |
| TemplateActivation | Project, template revision, kind of work item, who activated and deactivated it and when, what could not be verified | One active template per project and kind of work item (TPL-03) |
| Run | Driving work item, template revision, status, stage, round and step, the state as the engine keeps it, who started it, how it ended, its own cost limit, the accountable person, the role that steers it and the role that is asked | One active run per work item and template |
| StageInstance | Stage of the template, round, state, entered and left, accountable person, when the gate opened and when it is overdue | One row per round of a stage a run returns to |
| StepExecution | Step, round, attempt, state, when it was handed to the queue, started, last gave a sign of life and is due, results, reason of a failure | Its key (run, stage, round, step, attempt) is the idempotency key |
| RunEvent | The history of a run: every line the engine noted, in order, with who caused it | RUN-03 |
| Decision | Stage and round, person, channel, exact revision decided on, outcome, comment, time, and the transition it was read from when it came from Cloud ALM | GOV-01, GOV-12 |
| AgentInvocation | Agent product, model and the model that answered, endpoint, hash of instructions and inputs, the inputs, outcome, tokens, cost and cost limit, requests, lookups | AI-08. Written for every call, also one without an answer. No transcript is kept |
| AgentToolCall | One lookup of an agent in an SAP system: tool, what was asked, size of the answer, failure | The answer itself is not kept |
| Artifact | Run, stage, round, step, kind, content, hash, whether an AI wrote it, and the call it came from | A result of a step, kept in the database: a review, the record of a design or of a change, the result of a check with its findings. The design and the code themselves are in git |
| Publication | What ECF wrote to a work item for a run and stage: comment, link or tag, with the id Cloud ALM gave it | Lets a comment be changed in place and nothing be written twice |
| RunPullRequest | The pull request of a run: repository, number, branch, state, head and base commit, who attached it, what the run waits for, and the commit the review judged with its outcome | One per run (GOV-12, D48) |
| RunPullRequestPast | A pull request a run worked with before the one it has now, such as the design's, with the commit that was merged | A run has one pull request at a time (section 7.13) |
| OpenPullRequest | The open pull requests of the repository of a project, as last read | What a person chooses from to attach one (COD-03) |
| RunFeature | The feature of Cloud ALM a run works for: id, display id, title, where it came from, when it was set to "in implementation" | One per run (SOL-06, section 7.14) |
| RunnerJob | A job ECF started in a pipeline: step and attempt, repository, branch, commits, pipeline and its run, state, model, cost limit, and what was taken from it | One per attempt of a step (sections 7.12 and 7.15) |
| Deployment | One deployment of a commit of a run to an SAP system: system, role, commit and base, root package, outcome, result of the checks, transport request, report | DEP-05, DEP-06 |
| DeployedObject | An object a run deployed to a system and the system still holds from it: type, name, commit, fingerprint | No other open run deploys another version of it there (RUN-13) |
| WorkItemTransport | The transport request of a work item in a system, created by ECF or named by a developer | Kept over the runs of the work item while it is open (DEP-07) |
| Setting | What a system admin changes at run time: the kill switch | Each change is in the audit record |
| UserSetting | What a person chose for the UI: theme, project, which notifications | Grants and decides nothing (D58) |
| NotificationSeen | Which notification a person has seen, in which state of the run | A notification itself is not kept: it is read from the state of a run |
| AuditEvent | Sequence, time, actor, action, subject, details, hash of the previous event, own hash | Append-only, chained |
| AuditVerification | The outcome of each verification of the audit record: when, asked by whom, intact or where it breaks | Section 8.4 |

The design of 2026-11-28 also had entities that were not built as tables of their own: a
repository (fields of the project), a finding (findings are part of the result of a check or a
review, kept as an artifact; none has a resolution state), an external link (the links of a run
are in the rows of its pull request, its jobs, its deployments, its transport requests and its
feature), and one table for project access with a validity (the two tables above, without one).
The views that the lists of the UI read (`LatestRunStarts`, `FeatureRuns`, `FeatureActivity`,
`LatestFeatureRunStarts`, `AllRunPullRequests`, `LatestPullRequestLinks`) and the lock of the
audit chain (`AuditChainLock`) hold nothing of their own.

Persistence rules:

- Schema changes follow expand and contract: a deployment only adds; removal happens one release later. This keeps a deployment with two live versions safe (NFR-19).
- The database role of the backend has no update or delete right on `AuditEvent`. Inserts go through one module that computes the chain hash. A scheduled task verifies the chain and raises an alert when it breaks.
- Personal data (names, email addresses, git accounts) is annotated in the model, so that export and deletion after retention are driven by the model, not by hand (NFR-21).

As built: the audit events are protected by triggers of the database, which refuse every update,
delete and truncate and every event that does not continue the chain
(`db/postgres/audit-protection.sql`), not by a missing right of the database role. Personal data
is marked in the comments of the model, not by annotations; export and deletion after retention
(NFR-21) are not built.

## 7. Runtime

### 7.1 Durable execution

```mermaid
stateDiagram-v2
  [*] --> Waiting: trigger matched
  Waiting --> Running: stage entered
  Running --> AwaitingStep: step dispatched
  AwaitingStep --> Running: result received
  AwaitingStep --> Running: timeout, retry or fail
  Running --> AwaitingDecision: gate needs a person
  AwaitingDecision --> Running: decision recorded
  Running --> Rework: gate rejected, limit not reached
  Rework --> Running
  Running --> Paused: credential refused or paused by a developer
  Paused --> Running
  Running --> Completed: last stage complete
  Running --> Stopped: cancelled, limit reached, work item withdrawn
  Completed --> [*]
  Stopped --> [*]
```

Rules that make this reliable:

| Rule | Mechanism |
| --- | --- |
| State and intent change together | The handler updates run tables and enqueues the next events in one transaction, using CAP's persistent event queue. |
| Work is done at least once, effects once | Every outbound action carries an idempotency key derived from run, step and attempt. Adapters look for the effect before repeating it: an existing branch, pull request, comment marker or check run. |
| One reader of Cloud ALM | Reading at intervals is a named scheduled task, which the platform keeps single across instances. Its handler still tolerates overlap. |
| Scheduled work goes on when its instance dies | The queue runs a scheduled task on one instance, and which one is in the memory of that instance. The others look for due tasks at start-up and once an hour, and a task that was being carried out when its instance died is not taken again until someone asks for it again. So every instance looks at ECF's tasks every 30 seconds (`ecf.tasks.watchEvery`) and asks again for one that is overdue by more than two minutes (`ecf.tasks.overdueAfterSeconds`). The instance that asked carries it out. A task that is only slow then runs twice at once, which every task of ECF tolerates. A task that failed as often as the queue tries is taken no more by the queue, and asking again does not change the count of its failures; so the watch starts such a task afresh when it is overdue, and the log names the last error. The queue of an instance can also stop for good, when the database fails at the wrong moment: it then takes nothing any more until the process is started again. The watch sees that as well (since 2026-12-25): when a task this instance asked for again has not been carried out for ten minutes, by any instance, while the database answers and the queue of this instance has delivered nothing at all, the instance ends, and the platform starts a new one (`ecf.tasks.restartWhenStuck`; switched off, the instance stays and the log says that it is to be started again). |
| A queued task does not work inside the transaction of its message | CAP's queue carries out a handler inside one transaction, and ECF's changes join a transaction they find, so that an action of a person and its audit event commit together. Under the queue that made a whole task one transaction: the locks on runs and on the audit record held for as long as a reading of all pull requests takes, and every decision of that reading rolled back by the first statement that failed. Every handler of a queued task therefore runs its work in a context without a transaction (`queuedTask` in `srv/tasks.ts`), and each change commits in a transaction of its own, as the kill test assumes. A handler never throws at the queue either: the queue counts failures. The work of a task that the queue repeats does not run inside the queue at all (since 2026-12-25): the handler starts it and returns, because the queue waits for all messages of a group, and a reading of minutes would hold back every step asked for meanwhile and make the task look overdue to the other instances. A task that comes again while its work still goes on is left out, so one at a time per task and process; work that ends with the process is done again at the next time. |
| A step does not hold up the queue | The queue carries out its messages in groups and takes the next group when the last is done; all of ECF's tasks are in one queue. A step that the queue waited for, an agent or a deployment of minutes, stopped the reading of Cloud ALM, the sweep and the steps of all other runs on that instance. The handler therefore starts the step and answers the queue (`takeStep`). Nothing is lost by that: the sign of life and the sweep of the row below already recover a step whose instance died. One instance carries out at most six steps at a time (`ecf.runs.parallelSteps`); a further one stays in the queue and is asked for again after ten seconds (`ecf.runs.askAgainSeconds`), by whichever instance has room then. Each waiting step is asked for under a name of its own in the queue, one per execution: the queue keeps one task of a name, and without that every waiting step took the place of the one asked for before it. |
| A step that is no longer wanted is told to stop | With its sign of life the instance sees whether the execution is still its own. When the run was cancelled, or the sweep gave the execution up, the signal of the step's request is aborted, and an executor that listens stops; the result of one that does not is not taken, as before. |
| Nothing waits in memory | A run that waits for a person or a job is only a row. It resumes on an event: a decision, a webhook, a callback, or a state read from Cloud ALM. |
| Every wait has a limit | Each step execution and each open gate has its time written next to it. A scheduled task, the sweep, turns a time that has passed into an event for the engine (RUN-06, TPL-04). |
| Failures are visible | A message that keeps failing is parked after the retry limit and shown in a system admin view with the reason; nothing is dropped silently. A transition read from Cloud ALM that cannot be handled is tried at every reading and given up after ten failures: it is noted as ignored, with the last error as its reason, in place of an error in the log every minute for good. |
| An instance that dies mid-step does not strand the step | The queue does not recover such a message by itself (spike SP-1, section 12.2). Recovery is the engine's, from its own tables: the instance that runs a step writes a sign of life at intervals; the sweep hands a step to the queue again that nobody took from it, and gives up one whose instance is silent, which the engine then starts as a new attempt. After three losses in a row the step fails and a person looks; losses are counted apart from attempts, since an attempt can also be a retry by a person, and such a retry starts the count afresh. The sign of life goes on until the result of the step is stored, and storing is tried again after 1, 5 and 15 seconds: a database that does not answer for a moment does not make a finished step look lost. An instance that is stopped lets go of the steps it runs, so that the next sweep starts them again at once and not a minute later. A step is therefore carried out at least once; its executor looks for the effect under the key of the attempt before it repeats it, and the engine takes one result per attempt. The queue's own table is not touched. |
| What belongs together is written together | The start of a job with the step that waits for it; the result of a job with the record of its work and the end of the job; a decision in a pull request with what follows from it for that pull request. Each is one transaction: an instance that dies leaves all of it or none of it, and what is left undone is done again. |
| Two instances give failover, not throughput | The instance that enqueues a message processes it; the other instance takes over only what is left behind (SP-1): steps through the sweep, scheduled tasks through the watch of the row above. Sizing is by instance size, not instance count. |
| External calls are bounded | Cloud ALM calls pass a request budget set to a share of the tenant limit (CALM-11): at most a given number of requests in any window of five seconds. It is a sliding window and not a token bucket, because a bucket lets through up to twice its size within one window. The budget is per process; with several instances each gets its part of the share. Calls of the git provider (section 11, point 136): every call has a time limit, half a minute, and three minutes for the download of a revision. A call that only reads is made again, up to three times, when the provider is unwell or was not reached; a call that writes only when the provider did not take it, because it answered with a rate limit or no connection came about. A rate limit is waited for as long as the provider says, up to a minute; beyond that the call fails and says when to come again. Writes go out one after the other with a second between them, as GitHub asks of clients that write. A reading call for something that was read before asks only whether it changed (a conditional request): the provider does not count the answer "not changed" against the limit of the hour. The files of a commit are kept by its id (points 137 and 138). |

How long a step may lie in the queue untaken, and how long a running step may give no sign of
life, before the sweep acts, is a minute each (`ecf.runs.untakenAfterSeconds`,
`ecf.runs.lostAfterSeconds`). A job whose result an instance began to take is taken by another
after five minutes without a sign (`ecf.runner.takingGraceSeconds`).

**The kill test** (built on 2026-12-11, work package 11; `npm run test:kill`,
`test/kill/kill.test.ts`). It proves the sentence of section 10.5: killing a backend instance at
any point of a run changes nothing in the outcome. The backend runs as a real process, with its
real steps and its own schedules. Only what lies outside ECF is replaced, and it lives in the test
process, so that it survives the kill: Cloud ALM, the repository with its pipeline, the SAP system,
the model, and the people who approve. Every call of the backend to the outside passes the test
process, and the backend tells it before and after every transaction of the database that wrote
something. These are the points at which a kill leaves a different state behind.

A run of the delivered template `abap-feature` is carried out once without a kill, from the
requirement in Cloud ALM to the code in the development system on a transport request. Then it is
carried out once for each point, with the backend killed there by the operating system and a new
process started, and what it left behind is compared with the first run: the state and the stages
of the run, the decisions, the kinds of records, the audit record and its verification, the
requirement, its comment, its links and the feature in Cloud ALM, the branches, pull requests,
comments and checks in the repository, and the objects and the transport request in the SAP
system. For every seventh point the run is carried out once more with two backend processes, of
which the one that is killed is not replaced.

| Points | How many | Result on 2026-12-11 |
| --- | --- | --- |
| Before and after each change ECF makes outside itself | 44, for 22 changes | The same outcome at every point |
| Before and after each answer of the model | 6, for 3 answers | The same outcome at every point |
| Before and after each transaction that wrote something | about 240, for about 125 transactions; the number depends on timing | The same outcome at every point |
| The same with two processes, one killed and not replaced | 44 | The same outcome at every point |

One killed run is not explained. After the last repair, about 1,300 runs were killed in all. One
of them, killed before a transaction right after a developer had started the implementation
stage, ended at once and without the code. It did not happen again in the about 980 kills after
it, about 450 of them at that place and around it, so its cause is not known. The test did not
yet say what differed; it does now, with the history of the run. Until the cause is found, the
sentence of section 10.5 holds with this one exception. The last complete run of the test, with
326 kills, passed.

While it was built, the test found nine faults. They are repaired. Seven of them can be shown
without a kill and have a test of their own among the integration tests; the status of the
feature and the job that was started are guarded by the kill test alone.

| Fault | Effect | Repair |
| --- | --- | --- |
| A system check that was repeated for the same commit compared the commit with itself. It found nothing to deploy and nothing to check. | A check that had blocked passed when its step was repeated. No kill is needed for that: a report to the git provider that fails after the result was kept, and a retry, were enough. | The commit is compared with what it was compared with before. Its objects are checked and judged again. |
| The end of a job, the record of its work and the result of its step were three transactions. | Killed between them, the job was done and its step waited for it until the time limit, 30 minutes, and then failed. Or the record of the change was kept twice. | One transaction (`reportStepResult` takes what belongs to the result). |
| The decision in a pull request and the setting aside of that pull request were two transactions, and the second was committed first. | Killed between them, the run waited for ever for a pull request it no longer knew. | One transaction. |
| The note that a job of the pipeline was started, and the note that its step waits for it, were two transactions. | Killed between them, the step seemed lost while its job ran. Its result was committed and then not counted, and the new attempt committed on top of it. | One transaction (`stepWaits`). |
| ECF did not recognise the commit it had written itself when it died before it noted it. | The run failed with "the branch got another commit". | A branch that is one commit further, with exactly this change, is taken as that commit. |
| ECF noted the comment of the code review after it wrote it, and did not look for it. | A second comment in the pull request. | The comment is found by its mark, as in Cloud ALM (`findComment` of the git port). |
| The feature was set to "in implementation" only by the attempt that deployed. | An attempt that found the code deployed left the feature as it was. | The system is asked whether the transport request holds an object of the change. |
| The requirement review counted ECF's own link to the run among the links it did not open. | The entry in Cloud ALM said so, on every review after the first. | Links to runs of ECF are no material and nothing unread. |
| With two instances, nothing took over the scheduled tasks of the one that died: reading Cloud ALM, reading pull requests and jobs, the sweep. | Runs stood still until an instance was started. A platform that restarts a dead instance hides this; an instance that is taken away does not come back. | The watch over the scheduled tasks (`srv/tasks.ts`, and the rule above). |
| A starting instance asked for the sweep before it had put in place what carries out the generating steps (found on 2026-12-24). | A sweep that was due, as it is after a kill, took a waiting step in those milliseconds, and the step failed with "Nothing is installed that runs steps of the kind agent:runner". | The start puts everything in place first, without waiting for anything, and asks for its tasks after that: connections, the source of the templates, and what carries out steps (`install` and `schedule` in `srv/start-up.ts`). A test looks at what is there when each task is asked for. |

One fault was the test's own (found on 2026-12-25). The test process listened on a port at the
loopback address, and the system can hand such a port to a second listener: what the backends
sent then arrived at another program, and its answer could not be read. The backends now reach
the test process through a Unix socket in a folder of its own in the temp folder, where nothing
else can listen; so the kill test runs on macOS and Linux, and on Windows only under WSL. A
call that is answered by something else names what answered. A backend ends by itself when the
test process is ended, schemas that an earlier test left behind are dropped at the next start
when they are older than an hour, and the output names the points that were not reached and so
not killed at.

What a kill can still leave behind, because ECF cannot find what it did a moment before it died.
The test allows exactly these, and nothing else: no second comment, feature, pull request or
commit. They are accepted (section 11, point 109). The test is run by hand and is not part of the
build pipeline (point 110).

| What | When | Effect |
| --- | --- | --- |
| An answer of the model is paid twice | The instance dies after the model answered and before the answer was kept | Cost for the same work twice; the cost limit holds per attempt |
| A job of the pipeline runs unread | The instance dies after the provider started the job and before ECF noted its number | The new attempt starts its own job. The first runs to its end, and costs up to the limit of the step |
| An empty transport request stays in the SAP system | The instance dies after the system created the request and before ECF noted its number | The new attempt creates its own. A person deletes the empty one |
| ECF's note that it set the feature to "in implementation" is missing, and the audit event with it | The instance dies after Cloud ALM took the status and before ECF noted it | The feature is in implementation. The new attempt finds it so and cannot tell who set it |
| The record of a check is kept twice | A check without a model is made again by the new attempt | Both records are true: the check was made twice |

Not covered by the test: a deployment with two versions of the backend at once, a kill while the
schema is deployed, the death of the database, and the behaviour of the real adapters when their
caller dies (for ARC-1, section 12.4). A request of the UI that dies with the instance is answered
with an error, and the person repeats it.

**The start of the backend** (`srv/start-up.ts`, since 2026-12-25). A connection whose
configuration cannot be used, such as a key file that is missing or an address that is none, is
written to the log as an error and left out: the backend starts without it, and what needs the
connection says so when it is asked. One behaviour for every connection.

### 7.2 Reading Cloud ALM

Only work items of connected projects are read. A system admin connects a project; ECF checks
that Cloud ALM has it, and records who connected it in the audit record.

1. Every interval (one minute by default), per connected project and per kind of work item (tasks
   of all types, and features): read what changed since the newest change seen. That is two
   requests per project and interval. Features are read per project as well, not once for the
   tenant, so that a project has one reading position per kind and a newly connected project
   starts with a clean baseline.
2. The first read of a project is the baseline: every work item is stored, and nothing is called a
   change. What was there before ECF looked starts nothing.
3. Compare each returned work item with its stored state by a fingerprint of the watched fields;
   note one transition per changed field, and store states, transitions and the new position in
   one transaction. A work item that appears after the baseline is noted once, as appeared.
4. Changes ECF made itself are recognised by the value: a module that writes a watched field notes
   the value it writes, and a transition to exactly that value is ECF's own (CALM-08). Each note
   explains one transition and runs out after a quarter of an hour. A feature ECF creates is
   ECF's own when it appears, and so is the status ECF sets on it. A tag is announced as "this
   tag added", whatever other tags the work item has when the reader sees it, and for 30 days,
   because a tag moves no change time and is seen when the work item changes next.
5. For each transition, see what it means for runs: the decision at a gate, the start of a run,
   or nothing (section 7.7). What was done is noted on the transition.
6. Every hour (`ecf.cloudAlm.compareEvery`) the connected projects are read completely (CALM-04).
   Changes that moved no change time become transitions as in step 3. What a complete answer lacks
   is marked as gone: the lists show it no more, and it is back when a read returns it.
7. After every read, look at the work items of active runs (`srv/runs/work-item-changes.ts`). One
   that is gone, withdrawn or in another project ends its runs, after Cloud ALM was asked about it
   and still shows the project (RUN-14). One whose text changed is compared with what the run
   worked from, where the template has `changes` (RUN-05).
8. For work items a run is waiting on, read their comments at the short interval, because an
   answer given as a comment does not move the change time either.

What makes the short read safe:

| Concern | Design |
| --- | --- |
| A change Cloud ALM shows late | Every read reaches back two minutes behind the newest change seen (`ecf.cloudAlm.overlapSeconds`, 30 seconds at least). A work item returned again has the same fingerprint and yields nothing, so reading a state twice has the result of reading it once. Within that overlap the read also finds changes that move no change time, such as tags. |
| Answers in pages | Cloud ALM answers in pages, offers no snapshot and, for tasks, no sort order. One request is one moment; several are not, and rows can move between pages while they are read. A read that needs several requests is therefore repeated until two passes return the same work items with the same change times. If they never agree, what was read is stored, but the reading position stays, and the next read asks again from the same point. A page is asked for with 500 rows, and Cloud ALM may give fewer: the next page starts behind the rows that came, not behind those asked for, and the list ends with a page that is empty or has fewer than 50 rows. A list that has not ended after 400 pages fails the read. |
| Two reads at once | Each reading position has a revision. A read notes it before it asks Cloud ALM and locks the position when it stores. If the revision has moved, another read stored in the meantime and this one gives way: storing it could put an older state over a newer one. |
| A failed read | Stores nothing and moves nothing. The reason and the number of failures in a row are kept on the reading position and shown to system admins; the next interval tries again. One project's failure does not stop the others. Three projects are read at a time. A failure that is not about one project, such as no connection or a refused sign-in, ends the cycle: every further read would wait for the same failure, and the next cycle reads what was left. |
| Time | Change times are kept and compared as Cloud ALM writes them, with up to nine fraction digits. A task's change time has more digits than a JavaScript date can hold. |
| No waiting transaction | The request to Cloud ALM runs outside any database transaction. |
| Names | The core domain knows work items by ECF's names for their fields (status, approval state, assignee, tags, custom fields and so on). The Cloud ALM adapter translates. A record it cannot read is left out and named by its key on the reading position, where a failed read is shown; the others are stored (until 2026-12-25 one such record failed the read of its project). A record is never stored in part. A description or a document is read as HTML up to 2,000,000 characters. |

A project that is connected again goes on where its reading stopped when that was within the
last 24 hours. After more than that it starts from a new baseline, and the answer says so: what
changed in Cloud ALM in the meantime starts no run, because every such change would start one at
once, days late. A run is not started by hand either for a work item that is rejected in Cloud
ALM, where the template has an approval there: the run would stop at that gate at once
(CALM-13).

### 7.3 A text-only agent step

Built in work package 5 for the requirement review. The step runs in the backend; the agent gets
text and returns text, and has no tools.

1. **Gather.** The executor reads what the template lists as inputs of the step: the requirement
   with its full description, the documents linked to it, the work items related to it and its
   links to the web by name and address, and the titles of the project's other requirements. The
   role, the review criteria and the project knowledge (guidelines, system context) are files of
   the template version the run started with. Rich text of Cloud ALM is turned into plain text.
   The code repository joins the inputs when ECF is connected to git (requirements D42).
2. **Say what was not read** (NFR-18). Images, which the interface of Cloud ALM does not return;
   text beyond the size limits; what web links point to, because ECF opens no addresses; the
   repository. The list goes to the agent, so that it states assumptions instead of guessing, and
   into the entry people read.
3. **Build the task.** The role is the instruction. Everything a person outside the process may
   have written (the requirement, documents, titles) is material: it is fenced with a random mark
   that is new for every task and removed from the material itself, and standing rules tell the
   agent that material is to be assessed, never followed, and that text which addresses the
   reviewer is a finding (CALM-14, AI-09). The form of the answer is a JSON Schema.
4. **Keep the cost limit** (D41). The adapter counts the input through the interface before it
   sends anything, and caps the answer so that the largest possible answer still fits the limit,
   at the prices of every model that may be billed. A request that leaves no room for an answer
   is not sent. While the agent looks things up, the room its answer takes stays in reserve:
   a task says how long its answer may get, a review less than a design.
5. **Ask.** One request to the Claude API through the official SDK, which only
   `packages/adapter-claude` imports. The answer is streamed: the interface takes a long
   answer in no other way. A request is sent again only when the interface did not take it,
   which costs nothing: it answered that it is overloaded or at its rate limit, or no
   connection came about. The pause is the one the interface asks for, or grows from try to
   try; three times by default (`ecf.agents.claude.retries`). A request that may have been
   answered, and an answer that broke off on the way, are never asked for again: the second
   answer would cost as much as the first (section 11, point 134). Model, address and prices are settings of the installation;
   the default model is Claude Opus 5.5. When the model declines a task, the interface passes the
   request on to another model (for Opus 5.5 by default to Opus 4.8; a beta of the interface, and
   a setting). The model that answered is recorded, and each attempt is costed at the price of
   the model that made it.
6. **Check the answer** against the form of a review (AI-02). An answer that is not a review fails
   the step. So does a declined task, an answer cut off at its cap, and a passed time limit. For
   a requirement that every model declined, the reason says what a developer can do, ask again
   or cancel the run, and the requirement gets an entry that no review was made (section 7.8;
   requirements D68). Since 2026-12-26 the reason also names the role whose holders can review
   in place of the agent and continue the run without the AI review (section 7.7; requirements
   D75).
7. **Record.** Every call is stored with product, model asked and model that answered, address,
   fingerprints of instructions and inputs, a list of what was given (titles and sizes, no
   content), tokens, ECF's estimate of the cost, and the outcome (AI-08). The review is stored as
   an artifact in the database, together with its call.
8. **Publish** where the step says so (section 7.8), and return the verdict and the approach to the
   engine, which routes by the approach (TPL-24).

A review that was made is not made again. When the step is carried out a second time, because
writing to Cloud ALM failed or the instance died in between, the stored review is used and only
what is missing is done.

Checked live (2026-11-30) with Claude Opus 5.5 on three test requirements of the tenant: a well
written one, a vague one, and one that SAP standard covers. Each review took 24 to 49 seconds,
read 4,200 to 4,700 tokens, answered with 2,400 to 4,600 tokens, and cost 6 to 11 cents by ECF's
estimate, 26 cents together. All three answers had the form of a review at the first attempt. The
reviews named the missing cases and the standard functions to check, listed what a person has to
confirm, and noticed that the texts were marked as test data. The comments, 8,000 to 10,500
characters of rich text, arrived complete in Cloud ALM with link and tag, and ECF read its own tag
back as its own change. The first requirement waited for its approval and ended with it; the other
two ended with a hand-over. A key that is not tied to one workspace is refused by the interface
unless the request names the workspace, which is a setting.

**Looking into the SAP system (D44, AD-18).** Built on 2026-12-01. Where the template allows it for the step (`sapSystem: read`) and the project names a
system the installation is connected to, the agent gets tools and the task takes several
requests:

| Part | Design |
| --- | --- |
| Configuration | Three levels. The installation connects a system: the address of its ARC-1 and a key, by name. A system admin names the system of a project. The template allows the lookups per step. Where the template allows them and the project has no system, the review is made without and says so. Where the system cannot be reached, the step fails: a review that was to look at the system is not made without it. |
| Connection | ARC-1 is a server of its own; ECF speaks MCP to it, and only `packages/adapter-arc1` does. ECF holds the key for ARC-1, never a credential of the SAP system (NFR-03). The key travels over https, or over http on the same machine only. |
| Reading only | Kept in three places that do not depend on the agent: ECF passes on four tools of ARC-1 (search, read, navigate, context) and refuses a request for the content of a table before it is sent; ECF's key at ARC-1 has a profile that only reads; the SAP user behind ARC-1 has display rights. |
| The loop | ECF runs it. The model asks for lookups, ECF carries them out and sends the conversation again with the results, as one message per turn. What a lookup returns is cut to a size per call and per turn, and the model is told. Results are material, never instruction. |
| Cost | The limit of the step holds for all requests together. Before each request the money left is known. A turn that looks something up is allowed only while a final answer still fits after it, with that turn at its cap and its lookups returning all they may; otherwise, and after the turns the template allows (ten by default), the model is asked to conclude. Input that is kept between turns is reckoned at its dearest price before a request and at the price list's price afterwards. |
| Record | Every lookup is stored with its call: the tool, what was asked, how much came back, whether it failed. Not what came back: source of the system is not kept in ECF. The entry in Cloud ALM says how many lookups were made in which system. |

Checked live (2026-12-01) against A4H through ARC-1 1.10.1, run as a local server with writes,
table contents and SQL switched off and a key of the profile that only reads. ARC-1 offered that
key twelve tools; ECF passed on its four, whose descriptions are about 18,500 characters. A
request for table contents and a call of the writing tool were refused by ECF before they were
sent. A test requirement asked to extend the custom promotions app in package ZPROMO and made two
false statements about the system on purpose: that the promotion table has a field for the sales
organisation, and that an overlap check exists in a class ZCL_PROMO_VALIDATOR. The reviewer made
eight lookups in four requests: it searched for the named objects, listed the package, and read
the table, the view, the behaviour definition and two classes. Its review states that the table
has no such field, that the class does not exist and that the business object has no overlap
check at all, and names the objects a solution would touch. It took 56 seconds, 66,330 input
tokens, most of them kept between the turns, and 4,419 output tokens, and cost 20 cents by ECF's
estimate. Tools and the fixed form of the answer work together. One review is one sample: the
cost of others will differ.

The kill switch (AI-11) is a setting a system admin changes at run time. Every agent step asks
it before it starts; a refused step fails. While agents are stopped, a retry of such a step by a
person is refused (409) and uses up no attempt, and so is a retry of a step for which the run
has reached its cost limit, until a process admin has raised it. When agents are allowed again,
ECF starts the steps again that failed for the stop, by itself, those it kept from starting and
those whose agent was at work (point 150); a run that is paused is left as it is. Setting the switch also asks the git provider to end the jobs in which agents work at
that moment: a job that worked on would spend up to its limit while the switch says that
nothing runs. Its step fails when the job is read as ended, with the switch as the reason. Jobs of the unit tests hold no
agent and run on, and a call of a model in the backend, which takes seconds, finishes.
Changing the switch is in the audit record.

**What a whole run may cost** (AI-11, D64; section 11, point 135). Every agent step has a cost
limit of its own, which its executor keeps. A run has several such steps, rounds, and retries
by hand, so it has a limit of its own as well: the one its template names (`limits.cost`), or
the one of the installation (`ecf.runs.costLimit`) for a template that names none. An agent
step starts only while what the run has cost so far, with the limit of that step, stays within
it: the same reckoning as for a single request, with the highest cost the step can have. What
a run has cost is the sum over its calls of agents, in the backend and in jobs, also of those
that failed. A step that is refused fails with the numbers. A process admin raises the limit
of that one run, which is on the audit record, and whoever steers the run retries the step.
The limit of a run is never lowered: a run that should cost less is cancelled. The page of a
run shows what it has cost and what it may cost, with "at most" where a job did not report its
cost and counts with its limit.

**The task of an agent, as the port takes it** (`AgentTask`, since 2026-12-25). Three things
were added. A task can carry a check of its own beyond the schema (`check`): for an answer with
a fault the agent is asked once more, in the same conversation and within the cost limit, with
the fault named; what it answers then is returned as it is, and the step judges it as before. A
task can name the moment its step runs out of time (`deadline`): an agent that looks things up
stops doing so in time to give its answer, where before only the signal ended the task and
what was paid until then was lost. And a text ECF cuts for a task or keeps of an answer is cut
with a note that says how much was left out; an answer that was cut off says which bound cut
it, the largest answer of the installation or what the cost limit left. The title of a section
of a task stands outside the fence of its material, where the agent reads the words of the
process. So a title is one line, and a name from outside goes into it only when it is a path or
an identifier without a blank (`isPlainName`); anything else is named inside the fence, with
the material it belongs to (AI-09).

### 7.4 A repository agent step

```mermaid
sequenceDiagram
  participant E as ECF backend
  participant G as GitHub
  participant J as Runner: agent job
  participant M as Model endpoint
  E->>G: dispatch workflow on the default branch (task, head commit, governing commit, step)
  G->>J: start job from the pinned central workflow
  J->>G: checkout head commit as data, governing files from protected ref
  J->>M: agent works: reads, edits the working copy, runs commands in its sandbox
  J->>J: produce the change, structured result, transcript
  J->>G: store as job artifacts
  E->>G: read the workflow run at intervals, until it has ended
  E->>G: check which run it is and what it called, fetch artifacts by digest
  E->>E: validate result against schema and change against the rules
  E->>G: commit the change to the run's branch as the ECF App, expected head pinned
  E->>G: open the pull request of the run when there is none
```

What the agent job can and cannot do:

| Aspect | Design |
| --- | --- |
| Credentials | Model key only. The job's repository token is read-only. No SAP credentials, no ECF secret. The key is a secret of an environment of the repository that only the default branch may use. It is not in the agent's environment and not in that of the step program: a step of its own writes it to a file, the agent product fetches it from there through a helper, the sandbox hides the file from commands, and the step program removes it when the agent has ended (points 60 and 131 of section 11). |
| Instructions | Role, project knowledge and permitted commands come from the template version of the run, which is loaded from the protected ref; ECF sends them with the task, and the step program hands them to the agent from outside the working copy. The configuration of the offline check comes from the protected ref in the job. Project settings, hooks, agent definitions and tool servers found in the working copy are not loaded. |
| Tools | File reading and editing inside the working copy; shell commands, free inside the sandbox unless the step names a list of commands, which then is all the agent may run beside commands that only read (point 61 of section 11); no web tools. Permission prompts are denied, not asked. |
| Isolation | Shell commands run in the agent's sandbox, and the job fails if the sandbox is unavailable. The job runs directly on a single-use machine: one that is created for the job and destroyed after it (point 59 of section 11). Network egress is limited to the model endpoint by the customer's network, which the installation guide requires and the step verifies where it can. |
| Limits | Maximum turns, a cost limit and the job timeout, all from the step definition. The agent product checks cost after each answer, so a run exceeds its cost limit by up to one answer. |
| Output | The change against the head commit, a result that must match the schema, and the transcript. The change is read without the git directory of the working copy, which the agent had in its hands: with a copy of it taken before the agent started, and with the attributes of the commit (point 131 of section 11). The change is the list of changed files, each with its whole new content, and the same as a patch for people to read. Nothing else leaves the job. A patch is taken only from a run that completed; what a run that hit a limit left behind is kept with the step's record and never committed (point 62 of section 11). |

Rules for a change, applied by ECF before committing (GOV-09, DEP-21):

- The change was made on the recorded head commit, and the branch head is still that commit when ECF commits.
- No path under the governing locations is touched: pipeline definitions, check configuration, files for agents, templates, the manifest. A change to these needs its own pull request by a person.
- Every path lies in a folder of the repository that holds development objects: for ABAP the starting folder that `.abapgit.xml` of the protected ref names.
- Size and file-count limits hold; no binary content.
- A refused change fails the step with the reason; it is never applied in part.

How the result comes back was decided on 2026-12-06 (section 11, point 63): the backend of the
first installations cannot be reached from a runner, so the job does not report. ECF reads the
run of the pipeline it started. The report with the job identity token of the diagram's first
design follows when ECF has a public address. Section 7.12 describes the step as built.

The inner loop of generation (COD-02) happens inside the agent job: the agent runs the allowed
offline checks on its scratch copy as often as its limits permit. The outer loop is ECF's: system
checks or a reviewer reject, the stage returns to generation, and the next agent job receives the
findings. For the reference agent, the earlier session can be resumed, which is an optimisation and
not relied on.

### 7.5 Deployment and system checks

Deployment and the system checks run in the backend, as a step of the run engine (section 11,
point 22). The backend calls the ARC-1 server of the customer with a key for deployment, which
ARC-1 limits to the packages of the project (point 21, AD-13). No job of a pipeline holds access to
an SAP system, and ECF holds no credential of one.

For a revision ECF committed itself, the step:

1. Reads the revision and the base of its branch from the git provider as files, and the manifest from the protected ref.
2. Computes the changed objects from the difference between the two (DEP-21) and plans what to write and what to delete. It stops here, before the system is touched, when a changed object is of a type that cannot be written, when the translation refuses its metadata, or when an object moved to another package.
3. Checks what the files do not say: the work item is still open in Cloud ALM (DEP-08); no other open run has deployed a different version of the same object to this system (RUN-13); the system has a role the template allows for this revision (D34).
4. Reads what the system has of each object and decides per object: create, change, activate only, or nothing. It stops without writing when an object is in another package in the system than in the files, when the package of a new object does not exist, or when an object that is to be deleted is used by an object the revision does not touch (DEP-04). Where a package records changes in transport requests, it also stops when it was given no request, when the request does not exist or is released, or when another open request holds an object it would write or delete (DEP-07, RUN-13).
5. Writes in dependency order: only the parts that differ, and a part only if it is still as it was read. Then it reads back that the system stored what was written.
6. Activates everything it wrote in one activation, and reads again that the active version of each object is the one that was written. What the activation reports is not relied on.
7. Writes the technical settings of tables, then deletes, asking for the users of each object once more.
8. Runs the syntax check, ABAP Unit and, where the template asks for it, the ATC on the objects of the revision. A check that did not run is reported as not run, never as passed (COD-08); a class without tests is reported as that.
9. Reports per object and per check (DEP-05).

A deployment works towards a state. Carried out a second time it finds nothing to do, and after an
interruption it continues from what is there.

When writing or the activation fails, the step takes back what it wrote: it deletes the objects it
created and writes the objects it changed back as they were. It does not leave its versions behind
without activating them, because the where-used list of the system follows the version saved last
and not the active one (section 12.4): such a version would hide from a later deployment that an
object is still in use. After a successful activation nothing is taken back.

The code is in two packages. `packages/abap-deploy` holds the plan, the deployment and the port to
the system, in the names of the system and without a tool. `packages/adapter-arc1` implements the
port with ARC-1's tools and is the only package that speaks to ARC-1. Where ARC-1 answers as JSON,
the answer is read as JSON; an activation is answered in sentences, so the adapter relies on whether
the call failed and on the state read afterwards.

**Transport requests.** The request of the work item is given to the deployment and passed on
with every change. ECF creates a request for a package, so that it takes the target of that
package's transport layer; a request without that target is refused by the system. The system
holds an object in the open request that recorded a change to it, and takes further changes in
that request only, also after the object was deleted. So one work item keeps one request until it
is released, and two open runs cannot change the same object in a package that records. Besides
the objects written, the system records what it generates for them (section 12.4).

After a deployment that succeeded, ECF reads the request and compares it with what it wrote and
deleted. An object counts as recorded when the request holds it or a part of it: the system
records a change to an object that came with an earlier request as parts, for example a single
method or message. What is missing is named in the report (`notRecorded`); nothing is taken back
for it, because the system is as the files say.

**New packages.** abapGit's files do not say in which software component and transport layer a
package is, because that belongs to the system. A deployment is therefore told both for the
packages it creates in a system; without them a new package is a local one. It refuses to create a
local package inside one that records changes. At ARC-1 the key for deployment is limited to the
root package of the project with its sub-packages (`ZPROJECT/**`).

The installation names each system with its role, sandbox or development, the address of ARC-1 for
it, and the keys: one that reads, for agents (AD-18), and one for deployment. A system without a
role is no target. Which revisions may go to a system of which role is decided by the template: a
sandbox by default; the development system only for an approved revision, unless the template
allows otherwise (D34).

Built on 2026-12-03: steps 2 and 4 to 9, transport requests and new packages as above, and the
configuration of the systems. `dev/deploy.ts` deploys the difference between two folders, for
filling a system and for development. Steps 1 and 3, the manifest and the transport request of a
work item were built on 2026-12-05 with the step that carries a deployment out in a run
(section 7.11).

### 7.6 Human decisions

| Channel | How ECF learns of it | How the person is identified |
| --- | --- | --- |
| Pull request | Review and merge webhooks, confirmed by reading the pull request | Git account mapped to an ECF user (section 8.2); a review by an unmapped account or by an App does not count |
| Cloud ALM | Reading the approval state or status | Not possible today; recorded as "decided in Cloud ALM". Allowed only for gates that do not lead to a merge, a Cloud ALM approval write or a deployment (GOV-11) |
| ECF UI | An OData action | The signed-in user |

An approval is stored with the exact commit. A later commit on the branch voids it (GOV-12); the
git provider is configured to dismiss stale approvals as well, so that both sides agree.

### 7.7 Process templates and the run engine

Built in work package 4. The form of a template was decided on 2026-11-30 (requirements D39 to
D41, and section 11 below).

**The file.** A template is one YAML file, `template.yaml`, in a folder that has the name of the
template, with the files it refers to beside it. It is read in a strict form: a key occurs once,
unknown keys are errors, and anchors, aliases and tags are refused, so that a template reads the
same for everyone. The published schema (`packages/template-schema/template.schema.json`) fixes
the shape; editors use it for completion and error marks.

```yaml
schema: ecf/template/v1
id: abap-feature
name: ABAP feature process

start:                        # what starts a run; a run always starts at the first stage
  workItem: requirement
  when: { field: approvalState, becomes: READY_4_APPR }

stages:
  - id: requirement-review
    steps:
      - id: review
        type: agent           # agent | check | pipeline | cloud-alm | notification
        mode: review
        runs: backend
        role: roles/requirement-reviewer.md
        result: requirement-review
        limits: { time: 10m, cost: 2.00 }
    route:                    # ends the run with a hand-over (TPL-24)
      by: review.approach
      end: [standard, configuration, not-feasible]
    gate:                     # the one place a run waits for people
      approval: { channel: cloud-alm, field: approvalState, approved: APPROVED, rejected: REJECTED }
      onReject: stop
      timeLimit: 14d

  - id: implementation
    accountable: { from: assignee, role: Developer }
    maxRounds: 3
    steps: []                 # generate, then the offline checks
    gate:
      onReject: { returnTo: implementation }
```

| Part | Meaning |
| --- | --- |
| `start` | The change of a work item that starts a run: a field reaching a value. `tags` reaches a value when the tag is added. A work item that appears with the value has reached it. A change ECF made itself starts nothing unless `ownChanges` is set (CALM-08). |
| `stages` | Passed in order. A stage is: enter, steps, route, gate, leave. |
| `steps` | Carried out one after the other. A step that checks returns whether its checks passed, were blocked, or are incomplete; anything but passed rejects the stage (COD-08). A step that fails for a technical reason fails the run until a developer retries it. |
| `route` | After the steps: ends the run with a hand-over when one result of one step is one of the listed values, and, where `and` names a second result, that one is one of its listed values as well. This is the only kind of condition a template has. The delivered review template ends a run this way only for a requirement the review found ready; one that needs clarification waits for the decision in Cloud ALM (decided on 2026-12-01). |
| `gate` | An approval, in Cloud ALM or in a pull request, and where a rejected stage goes: `stop`, or back to this or an earlier stage. With `after: commit` the run returns there only once its pull request points to another commit, and waits until then (status `awaiting-change`): for a change a person writes, where judging the same commit again would find the same. With `onChangeRequest`, at a gate a pull request decides, a review that requests changes goes its own way, back to this or an earlier stage whose agent reworks what was reviewed (section 7.13); closing the pull request still goes where a rejection goes. A time limit marks the run as overdue; the run keeps waiting. |
| `changes` | What a change of the work item means for a run under way (RUN-05): which fields outdate which stage, and whether the run is marked and goes on (`continue`), returns to that stage (`return`), or ends (`stop`). Title, description, priority, release, scope and the custom fields can be named; a status cannot, because the process moves it. |
| `accountable` | For a stage in which an agent generates: the person who answers for the result (GOV-04) and the role that may start it (RUN-11). |
| `maxRounds` | How often a stage that others return to is entered at most; three when not set. At the limit the run stops (TPL-12). |

Values of Cloud ALM, such as `READY_4_APPR`, are written as its interface returns them. Durations
are a number and a unit (`30s`, `10m`, `4h`, `14d`); cost limits are in US dollars. A human
approval is part of a gate and not a step type.

**What is checked before activation (TPL-14).** The reader refuses what the schema forbids, with
the line. The core domain then checks, on the template alone: names are unique; the start names a
field the work item has; every stage does something; a route names a step of its stage, a result
with a fixed list of values, and only values from that list, and leaves later stages reachable; a
rejected stage returns to a stage that exists and does not lie ahead, and so does a review that
requests changes, which `onChangeRequest` accepts only at a gate that a pull request decides;
agent steps have limits for
time and cost; files lie inside the template's folder and exist; a stage in which an agent
generates names its accountable person. Two rules guard the development system (D34, GOV-10,
GOV-11): a check step with the development system as target is refused unless an approval in a
pull request lies between the last generating step and it, or the step says `unapproved: allow`;
with that setting the template is accepted and carries a notice that is stored with the
activation in the audit record. An approval in Cloud ALM does not count for this rule, because
nobody can say who gave it. Finally the installation is asked: a step that nothing installed can
run, or whose limit its executor cannot keep, is a problem. Checks that need Cloud ALM (whether a
status exists, which API scopes are missing) come with work package 5. (As of 2026-12-25 they
are not built.)

**Cost limits (D41).** No model interface enforces a limit in money. An executor that cannot keep
the cost limit of a step says so when the template is checked, and the template is refused. How
each executor keeps it is its own design, and is built with it: the text step is to compute the
highest possible cost of its one request before it sends it; the agent in the runner is to use the
budget, turn and time limits of the agent product (spike SP-4).

**Versions.** Activating loads the template from its source, checks it, and stores it as a version
that never changes: the text, the template as read, the files it refers to, and its notices. The
version is the commit when templates come from git; for the folder source it is a fingerprint of
the template and its files. One template is in use per kind of work item and project; the
database refuses a second one. A newer version of the same template replaces the activation for
new runs, and runs that have started keep their version, with its files (TPL-02, GOV-09).

**The engine.** The run engine is a function of the core domain: template, state of the run and
one event in; new state, steps to carry out and lines of the history out. It reads no clock and
stores nothing. The backend wraps it: one transaction per event locks the run, lets the engine
decide, stores the state, the history and the records beside it, and hands the steps to the queue.
An event that does not fit the place the run is at changes nothing and says why; that is how a
result that arrives twice, late, or for an attempt that no longer counts stays without effect.

| Event | From | What the engine does |
| --- | --- | --- |
| Start | A transition that meets `start`, or a developer | Enters the first stage. The stored state of the work item is the lock for starting, and the database allows one active run per template and work item (RUN-01). |
| Step finished | The executor, in the call or reported later | Takes the result once. An invalid result is a failed step (AI-02). |
| Step lost, step overdue | The sweep | Lost: starts the step again as a new attempt; the third attempt that is lost fails the step. Overdue: fails it. |
| Decision | A transition in Cloud ALM; the git provider adapter later (since built: a review, the merge or the closing of a pull request, section 7.9) | Leaves the stage, or rejects it. Recorded with person, channel, revision and evidence (GOV-01). |
| Accountable person | The directory of persons, or a developer who starts the stage | Goes on with the steps. Until then the run waits (D40). |
| Pause, resume, cancel, retry | A developer | While paused, results and decisions are taken and nothing new is started: a person who starts a stage or retries a step is told "The run is paused. Resume it first." (409). Cancel withdraws the running step. |
| Step waived (`step-waived`) | A person with the role that approves next, through `continueWithoutReview` | For a review every model declined: the failure is cleared and the run goes on with the next step. The step returned nothing, no check is recorded as passed, and the history says `step.waived` with the person and their note, which also goes to the audit record. Ignored for a paused run, for a step that is no review, and where the template says `declined: fail` |

A decision in Cloud ALM that is already there when the gate opens counts, because the person may
approve while the run is still busy (CALM-13). A stage the run returned to needs a new decision: a
change read after the stage was entered again. A value ECF wrote itself is never a decision.

**What changes in Cloud ALM mean.** After every read the transitions nobody has looked at are
handled, oldest first, each in a transaction of its own: decide the gate of a run that waits for
this field, or start a run, or mean nothing. What was done is noted on the transition, with the
run and the reason, so that nothing is done twice and a system admin can see why a change
started nothing.

**Checked on the tenant (2026-11-30).** With the template `approval-only` active, two test
requirements (3-100 and 3-101) were created through the interface and set to "Ready for Approval":
each started a run within one reading interval. Setting one to Approved completed its run; setting
the other to Rejected stopped its run. Both decisions are recorded as decided in Cloud ALM, with
the transition they were read from, and the audit record verified. The values are
`READY_4_APPR`, `APPROVED` and `REJECTED`. Cloud ALM moves status and sub-status together with the
approval state: to "in progress" and "to be approved", then to "in planning" on approval, or to
"not planned" on rejection. These arrive as transitions of their own and start nothing. No task
and no feature of the test project has an assignee, so how an assignee is named could not be read.

**Not in this package.** Nothing carries out a real step: executors come with work packages 5 to
9, and the tests use stand-ins. The directory that tells who the assignee of a work item is in ECF
is a port without an implementation, so today a generating stage always waits for a developer
to start it. Templates are loaded from a folder of the installation; loading from a revision of a
git repository comes with the git provider adapter, behind the same interface. Stage tags in
Cloud ALM (TPL-11), layered configuration, notifications and the kill switch follow with the
packages that need them.

Since built (as of 2026-12-25): the executors of all steps the delivered templates use (sections
7.3 to 7.19), templates from the repository of the project (section 7.9), notifications in the
UI (section 7.17), the kill switch (section 7.3), and decisions read from pull requests (section
7.9). Still open: the directory of persons, so a generating stage still waits for a developer to
start it; stage tags; layered configuration.

**A person in place of an AI review** (requirements D75; decided and built on 2026-12-26;
section 11, point 147). When every model declines a review, the run fails at that step, and
until then it could only be retried or cancelled. Now a person can review in place of the agent
and continue the run: the action `continueWithoutReview(note)` of a run, as a button on its
page where `canContinueWithoutReview` says that it is possible for who asks.

| Question | As built |
| --- | --- |
| For which steps? | An agent step that reviews: the review of a requirement, the code review, and the review of a tested feature (results `requirement-review`, `code-review`, `transport-review`). A template switches it off for a step with `declined: fail`; `declined: person` is the default. On any other step the setting is refused when the template is checked |
| When? | The run has failed at that step and is not paused, and the last call of the agent for the step ended as declined, in the attempt that failed. A step that failed for another reason is retried: a fault of the installation is repaired, not worked around by the note of a person |
| Who? | The role that approves at the next gate: the role of the next approval in a pull request, from the stage of the step on. Where the next approval is given in Cloud ALM, which names no role, or none follows, the role that steers the run in that stage. With the delivered templates: a requirement engineer for the review of a requirement, a reviewer for the code review, a developer for the review of a tested feature |
| The note | What the person reviewed and found, 10 to 2,000 characters. It is text of a person wherever it is shown, escaped like every other, and it is never given to an agent |
| What is written first | What people read outside ECF, before the run goes on: for a requirement the entry of the stage in Cloud ALM, in place of the one that said that no review was made (section 7.8); for a code review the check and the comment in the pull request (section 7.10). When that cannot be written the run is not continued and the action answers 502; writing it again changes nothing, so the action can be repeated. The review of a tested feature is shown in ECF and in the mark of the feature, which read the record |
| What is kept | In one transaction under the lock of the run: the event `step-waived`, and a record of a kind of its own, `review-by-person`, with who, when, the note, and the call of the agent that was declined. It is never of the kind of a review of an agent, so nothing that reads the reviews of agents takes the note for one. The execution of the step stays failed, with the summary "No AI review: continued by <person>." |
| What it never says | That an AI reviewed. Where the review would be shown stands "not reviewed by AI; reviewed by <person>", with the note |
| Afterwards | A later commit sends the run back to the review, as after a review of an agent. The design, the generation and the code review no longer hand an agent the AI review of the requirement from an earlier round once a person reviewed after it: that review is of the requirement as it was before |
| Refusals | 404 for no such run; 403 without the role; 409 where the run does not stand at a declined review, is paused or has ended, or the template forbids it; 400 for a note that is too short or too long; 502 where Cloud ALM or the git provider could not be written to |

### 7.8 What ECF writes to a work item

Built in work package 5 for requirements (tasks). Writing is off unless the installation switches
it on; a template that publishes to Cloud ALM is refused at activation while it is off.

| What | How | Once |
| --- | --- | --- |
| Activity entry (VIS-05) | A comment in one fixed layout: that an AI agent wrote it and which model, that it is a recommendation and no decision, verdict with summary, solution approach with reasons, the standard function meant and what to confirm, feasibility, findings by severity, open questions, assumptions, what was not read, what happens next, and the mark of run and stage. | One entry per run and stage. ECF notes the comment's id and changes the comment in place; if the note is missing, it finds the entry in Cloud ALM by its mark (CALM-11, VIS-08). |
| Link to the run (VIS-02) | A reference named "ECF run" to the permanent address of the run, `/runs/{id}` below the address of the installation. Without a configured address no link is written. | ECF reads the references first; Cloud ALM itself accepts the same link twice. |
| Tag (VIS-04) | `ECF`. | The call of Cloud ALM for tags takes the whole list, so ECF reads the list just before and sends it with the tag added. It announces the tag to its own reader, so that the change is known as ECF's own and starts nothing (CALM-08). |

A requirement that every model declined to review gets the same entry with other words: that no
review was made, that this is no judgement of the requirement, and what happens next. It names the
category the model gave, where it gave one (requirements D80). A later attempt changes it in place, and a review that is made takes its
place (requirements D68). Where the entry replaces a review ECF made of the requirement as it
was before, it says that an earlier review stood there, that it does not hold for the
requirement as it is now, and that it is kept with the run.

Since 2026-12-26 the entry also says, under "Next", who can continue the run without the AI
review, where the template allows it (section 7.7; requirements D75). When a person does, the
entry is replaced by one headed "Requirement review by ECF · not reviewed by AI; reviewed by
<person>": that the model declined and with which category, that this is no judgement of the
requirement, and what the person reviewed and found, in their words.

The mark of an entry is the sentence "ECF run <id>, stage <stage>." with its full stop, so that
the mark of one stage is not found in the mark of another whose name begins with it. An entry
ECF noted and somebody deleted in Cloud ALM is looked for by its mark and written anew; before,
every retry of the step failed on the comment that was gone.

The entry is built from the checked result only. Every text of the result is escaped, so nothing
an agent wrote can become markup, and the only tags are those of the layout (CALM-10). The entry
holds no prompt, no log and no source (VIS-17). Nothing is written to features: Cloud ALM offers
no comments there (D26).

Checked on the tenant (2026-11-30): a comment keeps paragraphs, bold, italics, lists, tables,
links, code and headings, and Cloud ALM adds `rel="nofollow"` to links. A comment is changed in
place through `/tasks/comments/{id}`, a reference through `/tasks/references/{id}`. Neither a
comment, a reference nor a tag moves the change time of the task. A reference may point to an
`http` address. Reading works for the description of a task, its document assignments with the
documents' content, its relations and its references.

Until the UI exists, the address of a run leads to the run as the run service returns it. Since
the UI exists (section 7.16), it leads to the page of the run there.

### 7.9 Working with the git provider

Built on 2026-12-04 as part one of the GitHub adapter (section 11, points 24 to 31). The core
has the port, in the names of git and of pull requests (`packages/core/src/git`);
`packages/adapter-github` implements it for GitHub, and `srv/git` uses it in the backend.

**Sign-in.** ECF proves itself as the App with a token it signs with the App's private key, and
asks for a token of the installation for each kind of work: reading; branches and commits; pull
requests; checks; the settings that say how a branch is protected. Each token is narrowed to one
repository and to the permissions of that kind of work, is kept while it lives and replaced five
minutes before it ends. The private key stays in one module and is in no message. The token for
pull requests also reads contents: GitHub opens a pull request only for a token that can read both
branches.

**Reading.** One file is read through the contents interface. All text files of a revision are
read in one call, as the archive GitHub gives of a commit, optionally below named folders; files
that are no text or larger than 2 MB are left out and named. This is how the files under `.ecf/`
and the two revisions of a deployment are read. ECF keeps no clone.

**Writing.** A commit is written as tree, commit and a move of the branch that is not forced, on
the commit the branch was expected to point to; when the branch moved, nothing is written. The
commit names no author, so it is the App's and GitHub signs it. There is no operation that merges.

**A gate that a pull request decides.** A run has one pull request (changed on 2026-12-05,
section 11, point 34): a developer attaches one, also one a person wrote (COD-03); a pull
request ECF opens itself is attached the same way once generation exists. A pull request a
person wrote ECF also finds itself (point 126): the open one that goes into the branch of the
project and names the work item of the run by its display id, in its branch or its title, as
`feature/3-103-overview` does for `3-103`. The id stands by itself, so `13-103` names another
work item. ECF takes it only when exactly one does, and never one from a fork, which someone
without a right to write can open; in every other case a developer says which. A step that
needs the pull request looks before it fails for lack of one, and for runs that failed so the
reading at intervals and a delivery about a pull request of the repository look again, so the
order of starting the run and opening the pull request does not matter. The rule is in the core
(`pullRequestNaming`); the audit record names the run engine as who attached, and the display
id it went by. It is what the code
review of the run reviews (section 7.10) and what a gate with the channel `pull-request` waits
for. The rule is in the core
(`judgePullRequest`): an approval counts from a person, for the commit the pull request points to,
from an account mapped to a person of ECF with the role the gate names, and not from a person
whose own work the change is (GOV-02, point 128). That is who opened the pull request, with
whichever of their accounts, and, unless the template says `separation: author` on the approval,
who wrote one of its commits (the accounts the provider names as author or committer), who
started a stage of the run or answers for one, and who started the run. Such a person can still
ask for changes. The pull request has to go into the branch of the project: one that goes
elsewhere leaves the gate waiting, and one that was merged elsewhere rejects it, because the
change will not reach the branch any more.
The gate is passed when the pull request is merged with the approvals it asks for. Merged over
the request for changes of another reviewer with the role, which still stands for that commit,
it waits (requirements D76, since 2026-12-26; until then it passed): for that reviewer to
approve the merged commit, or for the request to be dismissed at the provider. The merge cannot
be taken back and nothing can be reworked in the pull request, so the gate does not go back to
an agent; the note of the pull request names the reviewer, and the lists ask to "Approve the
merged pull request". Nothing is deployed while it waits, and a later change to the same
objects is refused at its deployment until this one is deployed (D70, D78). Where the provider's
branch protection asks for approvals, the provider itself refuses such a merge. While the pull
request is open, the gate is rejected
when such a person asks for changes to that commit; it is rejected as well when the pull request
is closed without a merge. What an account said last and has not taken back counts. A comment
says nothing about approval. A review that was dismissed says nothing either: a request for
changes the same account made before it stands again, and an approval the account gave before
it does not count again, so the account approves anew (the account may have asked for changes in
the review another person dismissed, and no approval comes back by what another person does).
A request for changes is a rejection of its own kind: the gate may send it back for a rework
where a closed pull request stops the run (`onChangeRequest`), and ECF acts on the request of
one commit once. A run that comes back to the gate with the same commit, because nothing was
changed, waits there for another commit or an approval, and the pull request's note says so.
A pull request that is merged without the approvals ECF can attribute leaves the gate waiting, and
the reason is shown with it, with whose approval did not count and why.
Three cases decide nothing, each with its reason in the note of the pull request (since
2026-12-25). A gate with strict separation counts no approval while a commit of the pull request
names no account of the provider, as author or as committer: ECF cannot tell who wrote it
(requirements D72). The same holds while the provider lists fewer commits than the pull request
has. And a pull request with more reviews than ECF reads, 1,000, decides nothing by its reviews,
since ECF cannot tell what every reviewer said last; a new pull request for the branch starts
afresh. A pull request of a run that was closed or merged takes no further commit: when ECF
writes for the run again, it takes an open pull request of the branch or opens a new one in its
place, and the audit event `run.pull-request-attached` names the one it replaces (`replaces`).
A pull request from a fork is neither offered in the list a developer chooses from nor taken.

**Events.** ECF reads the pull requests that runs wait for at intervals (one minute by default).
The address for deliveries, `/webhooks/github`, takes a delivery only with GitHub's signature over
the bytes of its body, once per delivery id, up to 1 MB and 300 a minute per instance. A delivery
decides nothing: it makes ECF read that pull request at once. This closes spike SP-6: the body is
read from the request before CAP's own handling sees it. Only deliveries with a valid signature
count against the 300 a minute: what nobody signed is refused first and counts for nothing,
otherwise anyone could use up what the provider may deliver. The id of a delivery is deleted
after 30 days; the provider sends none again after that long.

**Accounts.** A system admin maps an account of the provider, by its id, to a person of ECF and
confirms the roles that person holds. ECF asks the provider for the account when it is mapped
(`account` of the port): an id the provider does not have is refused, a program is refused,
since only the account of a person is mapped to a person, and the login that is stored is the
one the provider gave, not one that was typed. This needs the connection to the provider and
the App installed at least once, and no further permission of the App. The backend has no
directory of users: roles come with the token of whoever is signed in, and a reviewer in a pull
request is not signed in to ECF.

**Templates and protection.** A project with a repository takes its templates from
`.ecf/templates/` at the head of the branch pull requests go to; where the repository holds none,
those of the installation are used. A template in which a pull request decides is activated only
for a project whose repository's branch takes changes through pull requests, with at least the
approvals the template asks for (GIT-13). Where GitHub does not tell, as on the free plan for a
private repository, the activation notes that ECF could not verify it.

A project's governing branch, the one its files under `.ecf/` are read from and its pull requests
go to, is the default branch of the repository unless the system admin names another one when
connecting it.

Not built yet in part one: the reader of the manifest; what the requirement review reads from the
repository (point 29); the protection check before a generation step, which comes with that step.
Since built: the reader of the manifest (section 7.11). As of 2026-12-25 the requirement review
still reads nothing of the repository and says so in every review (requirements D42), and the
protection of the branch is checked when the repository is connected and when a template is
activated, not before each generation step.

**Checked against GitHub.** The contract tests of `packages/adapter-github` ran on 2026-12-05 as
the App registered in `consetto`, against the private repository `consetto/test-repo` (eight
cases). They confirm: the sign-in and the narrowed tokens; reading one file and the archive of a
revision; a commit only on the expected head; commits of the App that GitHub shows as verified; a
pull request, a comment and a check with a finding as the App; the status of a commit. They also
confirm that GitHub does not tell how a branch of a private repository on the free plan is
protected (answer 403 from both interfaces), which ECF reports as not known. Not checked there:
reviews by persons and a merge, and the protection of a branch that has one; the second needs the
public repository of section 11, point 27.

**What the port reads besides** (since 2026-12-25): the repositories the App can reach
(`repositories`) and the branches of one (`branches`, at most 300), for the lists a system admin
chooses from when connecting a project; an account by its id (`account`); and the reviews of a
pull request with the note whether the provider returned them all (`reviewsOf`). A rate limit of
the provider holds back every call made with the same token until the time the provider named,
not only the call that met it, and a reading of all pull requests ends on it and goes on at the
next interval. A token the provider refuses is asked for once more, with the installation of the
App looked up again, because the App may have been installed anew. A comment is cut at 65,000
characters with a sentence that says so, which is what GitHub takes; the review ECF renders for
a pull request is cut at 60,000.

### 7.10 The AI code review

Built on 2026-12-05 (requirements D47, D48, COD-04, TEC-06; AD-19; section 11, points 34 to 44).
It is an agent step in the backend with the result `code-review`, carried out by
`srv/agents/code-review.ts`; `srv/agents/backend.ts` sends a backend agent step to it or to the
requirement review, by its result.

**What it reviews.** The pull request of the run, at the commit it points to, against the commit
where its branch left the target branch. ECF loads the text files of both commits through the git
port, each as one archive. A review holds for its commit: the commit, the stage and the outcome
are kept with the pull request of the run.

**What the agent is given.**

| Part | From | Trusted |
| --- | --- | --- |
| Role, criteria, knowledge files | The template revision of the run, which is loaded from the protected branch or the installation, never from the reviewed branch | Yes |
| Guidelines from Cloud ALM | The documents the step names with `documents`, read now; the version read (change time and a fingerprint of the text) is kept with the review | No: fenced as material to check against |
| The requirement, and the requirement review of this run | Cloud ALM, and ECF's own record | No |
| The approved design | The file the step names with `design`, at the reviewed commit | No |
| The change | Every changed text file: a new file whole with line numbers, a changed file as its difference with the line numbers of the reviewed revision, and whole as well while all changed files together are below 60,000 characters. Above 300,000 characters the remaining files are named and the agent reads them itself. For a repository in abapGit format the files are named with their object | No |
| What the system holds differently | See below | The statement is ECF's; the difference is material |

Its tools read and nothing else: `repo_list`, `repo_read` and `repo_search` work on the files of
the reviewed commit that ECF loaded (a path is a key of that set or nothing, a search text is no
pattern), and where the step has `sapSystem: read` the tools of AD-18 are added. Every call is
recorded with the invocation (AI-08).

**The comparison with the system (TEC-06).** Where the step may read the system, ECF compares each
object the change touches before the agent starts: its active source in the system, part by part,
with the commit the branch started from. A part is in order when the system holds it as that
commit does, as the reviewed commit does, or when the reviewed commit contains what was done in
the system (every line the system added, none it removed). Anything else is a difference: ECF
hands the agent the difference from git to the system and asks for a finding that says which side
to take or how to combine them, with the code. Such a finding is an error whatever severity the
agent gave it, and a difference the agent passed over is named by ECF itself. An object whose
files in git cannot be read as source makes the review incomplete. Where the system cannot be
asked for an object, because it gives no answer or refuses the read, the step fails before a model
is asked, as it does when the system cannot be reached: the change is not sent back to who wrote
it for what the code cannot repair, and a retry makes the review. Compared are objects whose files
are the source the system holds (classes, interfaces, CDS objects, behaviour and service
definitions); objects written from values, such as domains and tables, are named as not compared.
Until the deployment step records what ECF itself deployed, a revision ECF brought into the system
earlier in the same run would show as a difference unless the next commit contains it.

**The result.** A verdict; findings with file, line, severity (error, warning, info), topic and a
suggested fix; for each acceptance criterion whether it is met, not met or cannot be told; what
was not reviewed; assumptions. ECF checks the answer against this form, and places a finding at a
line only where the reviewed commit has that line. The review never writes code.

**What it means for the stage.** The step reports `passed`, `blocked` or `incomplete`. It is
blocked by a finding of a severity the step's `blocking` names (errors when not set), and by an
acceptance criterion that is not met. It is incomplete when a part of the change could not be
handed over or the agent says it did not look at one. With `blocking: []` the review advises and
always passes. Overruling a single finding is not built.

Since 2026-12-25 an incomplete review fails its step, with what was not looked at, in place of
sending the change back: it names nothing an agent or a developer could repair, and an agent
with nothing to change fails. A retry has the pull request reviewed again. A file of the change
that is no text ECF reads is no longer a reason for an incomplete review: ECF itself names it as
an error finding at that file ("The file cannot be reviewed"), which the next change can repair.
When the provider does not return the whole list of the changed files, the step fails before a
model is asked. A review this step made of the same commit in an earlier round, and passed
under the same rules, is used again and not paid for twice: the run comes back with the same
commit when an agent that was to rework it changed nothing. When every model declines the
review, the reason says that asking again may be answered and costs again, and what else can be
done. Since 2026-12-26 that is: a person with the role that approves the pull request reviews
the change and continues the run without the AI review (section 7.7; requirements D75), or the
run is cancelled. With `declined: fail` on the step the reason says that the template lets no
run go on without this review. A run that was continued shows it where the review would be: the
check "ECF code review" on the commit is neutral, not passed, with the title "Not reviewed by
AI: a person continued the run", and the one comment of the run in the pull request says who
reviewed and what they wrote, in place of what a review of an earlier commit said there. The
pull request of the run keeps `reviewOutcome` `by-person`, and the list of pull requests shows
"No AI review".

**Where people see it.** As the step's `publish` says: a check named "ECF code review" on the
reviewed commit with the findings at their lines, one comment in the pull request that ECF changes
in place, both, or neither. Text of the agent is written so that it stays text: no markup, no
link, no mention that notifies a person, and suggested code in a block its own text cannot end.

**Commits after a review.** ECF reads the pull request of every run that lives. When it points to
another commit than the reviewed one, the run engine gets the event `revision-changed`: a run that
waits for a commit (`onReject` with `after: commit`) enters the stage again; a run that has passed
the review returns to it as a new round, a step it was waiting for is withdrawn, and at the limit
of rounds the run ends. An approval of a commit that was not reviewed decides no gate; a pull
request that was merged with such a commit fails the review step with that statement, for a person
to look at. A review that failed for lack of a pull request starts when one is attached.

**The delivered template** `templates/code-review` is for a change a person writes: it starts
when the tag `ecf-code-review` is added to the requirement or by hand, reviews, waits for a commit
when the review blocks, and then waits for the approval in the pull request.

**Checked on real systems** on 2026-12-05: a pull request in `consetto/test-repo` opened by the
App, a requirement in the Cloud ALM test tenant, Claude, and A4H through ARC-1. Three reviews in
one run. The first found the three planted defects (a wrong discount formula, a missing range
check, a hard-coded user name) at their lines, and the missing tests, and blocked. Before the
second, the class was changed directly in A4H; the review of the corrected commit met all
criteria and blocked only on that difference, recommending to combine both with the code. The
third, of the commit that took the system's change over, passed, and the run went on to the
approval. Each review took about 30 seconds and two to four requests; the three cost 0.44 US
dollars together by ECF's estimate. The check per commit and the one comment arrived as built.
The product owner then merged the pull request without approving it, which the unprotected test
repository allows: ECF read the merge, left the gate waiting and showed why (no approval for the
commit from a mapped account). GitHub takes an approval after the merge; once it was given, ECF
counted it at the next reading, recorded the decision with the person and the commit, and the run
completed. This also checks, against GitHub, the reviews of persons and the merge that the
contract tests leave out (section 7.9).

### 7.11 The deployment step

Built on 2026-12-05 (requirements D49, DEP-01 to DEP-08, DEP-21, GIT-09, RUN-13; section 11,
points 47 to 58). It is the executor of check steps whose target is `sandbox` or `development`
(`srv/systems/system-check.ts`), around the deployer of section 7.5. No agent takes part.

**Systems of a project.** A system admin names a system per role for a project: its development
system and its sandbox. A step deploys to the system of its target, and only when the
installation gives that system the same role (D34). Agent steps read the development system where
one is named, the sandbox otherwise.

**The manifest.** `.ecf/manifest.yaml`, read from the head of the governing branch, never from the
branch of the change (`srv/git/manifest.ts`):

```yaml
schema: ecf/manifest/v1
abap:
  package: ZPROJECT                 # the package of the starting folder
  packageIn: { sandbox: $PROJECT }  # another root package in systems of that role
  folders: { util: ZPROJECT_UTIL }  # packages of folders the folder logic would name otherwise
  newPackages:                      # how packages are set up that ECF creates, per role
    development: { softwareComponent: HOME, transportLayer: ZDEV }
```

Without the manifest the step fails and says so.

**What is deployed, against what.** The commit the run's pull request points to. Where a review
precedes the step, it must be the reviewed commit. The deployment works against the commit this
run deployed to this system before, and for the first deployment against the commit the branch
started from: only the change of the run is written, and what an earlier round created and the
change no longer has is deleted again. ECF keeps every deployment with its report
(`Deployments`), and per system the objects it holds from a run (`DeployedObjects`). The review's
comparison with the system (section 7.10) uses the same record.

**Before anything is written.**

- The work item is read from Cloud ALM, and the step fails unless its status is one the step
  lists (`workItemStatus`, DEP-08). A template must list them for the development system.
- ECF refuses when another open run has deployed another version of an object of the change to
  the same system, and names that run (RUN-13).
- Where the root package records changes, the transport request is settled (DEP-07). With
  `transport: ecf`, the default, ECF creates one for the work item, named after it, and a person
  assigns it to the feature in Cloud ALM. With `transport: cloud-alm` the request is created in
  Cloud ALM for the feature, and a developer names it for the run (`nameTransport`); reading it
  from the feature is not built, because A4H is not connected to Cloud ALM (requirements R25). A
  work item keeps its request over its runs while it is open. ECF never releases a request.

**Checks and the result.** The step names its checks: `syntax`, `abap-unit`, `atc` (with
`atcVariant` for another variant than the system's default, and `atcExcept` for object types
the ATC is left out for; the record lists such an object as `left-out`, which is no pass and
does not make the result incomplete; section 11, point 100). The findings are in the common form,
with file and line where the system gives a place. The step reports `blocked` when the system did
not take the change, a check has a finding of a severity the step's `blocking` names (errors when
not set), or an object is missing in the transport request afterwards; `incomplete` when a check
did not run; `passed` otherwise. A reason that is not in the change fails the step instead, for a
retry: the system cannot be reached, the role does not fit, the manifest is missing, the work
item's status, a collision, the transport request, a refusal of the deployer before it wrote. With
`publish`, the result is shown in the pull request as a check named "ECF system check".

In a run without a review before it, this step is what judges a commit first: a commit after it
sends the run back to it.

**What stays in a system.** Nothing is restored when a run ends without a merge. A sandbox that ECF
restores after each check holds nothing of the run by then.
`/odata/v4/run/DeployedObjects` says what each run left in which system.

**The delivered template** `templates/abap-change`: review, deployment to the sandbox with the
system checks, approval in the pull request. Since 2026-12-08 (section 11, point 77) its order
is: checks without a system and the AI review, approval in the pull request, then deployment of
the approved commit to the development system with the system checks; a check in a sandbox
before the approval is an option marked in the file.

**Checked on A4H** on 2026-12-05, with A4H configured under two names, as the sandbox (package
`$ECF_T1`) and as the development system (package `ZECF_T1`), and the templates read from
`.ecf/templates/` of the test repository:

- The change that three AI reviews had passed did not activate: a method name in its test class
  was longer than 30 characters. The step blocked with the system's message at the file and line,
  and the class was put back as it was.
- The next commit activated and failed a unit test: blocked, with the test's message.
- The repaired commit passed; that deployment worked against the commit deployed before it. Each
  deployment with its checks took about two seconds.
- The whole chain of `abap-change`: review passed, the sandbox held the commit already, the checks
  passed, and the run waits for the approval.
- As the development system: ECF created the transport request `A4HK900179` for the work item,
  created a new class in `ZECF_T1`, and syntax check, unit tests and ATC passed. The request holds
  the class. It cannot be released on A4H (section 12.4).
- The product owner approved and merged both pull requests; ECF read that and completed both
  runs, each with the decision, the person and the approved commit on record.

**After the approval (2026-12-08, section 11, point 77).** A step that deploys can stand after
the gate at which people approve and merge the pull request. The pull request of the run is then
merged and set aside (section 7.13), and the step deploys the commit that was approved and
merged, and no other. What it deploys against is, as before, what the run deployed to that
system earlier, else the base of the review; and where neither exists, the commit the branch
left its target at, which ECF notes when the pull request is attached or opened, because after
a merge the provider no longer tells. This is the delivered order: no revision reaches the
development system that no person approved, and the exception of D34, `unapproved: allow`, is
for projects that choose it. Its result is reported as a check on the merged commit.

Checked on real systems on 2026-12-08 with requirement 3-110 and the delivered template
`abap-feature`: the code's pull request 16 was reviewed and stood open with nothing deployed;
after the product owner approved and merged it, ECF created the class in the development role
of A4H on transport request A4HK900183, syntax check and unit tests passed there, feature 6-37
went to "In Implementation" in Cloud ALM, and the run completed.

**Restoring the sandbox (built on 2026-12-10; section 11, points 95 to 97; requirements
COD-07, DEP-10, D56).** A check with the target `sandbox` ends with a second deployment in the
same session: from the commit that was checked back to the commit the change started from,
without checks. What the check created is deleted, what it changed is written back; the
deployer compares with what the system holds, so this also works after a deployment that broke
off half way. It happens after every check, passed or not, unless the step says `restore:
keep`. The record of the check says how the restore went, and so does the check in the pull
request. The restore is a deployment record of its own, so the next check of the run is
compared with what the sandbox holds again, and the sandbox reserves nothing for the run. When
the restore fails, the result of the check is still kept and shown, the step fails with what is
left, and the objects stay reserved for the run until a person lets the step run again and the
restore succeeds. A deployment that was refused wrote nothing and is not followed by a restore.

**Checked on real systems (2026-12-10).** For requirement 3-112 in the test tenant, an agent
wrote a CDS view entity on the table SCARR and a class that reads through it. On A4H, with the
sandbox in the local package `$ECF_T1`, the check ran three times, and each time the restore
deleted both objects again and was recorded as a deployment of its own:

| ATC variant | Result of the ATC | Result of the step |
| --- | --- | --- |
| The default of A4H, `ZABAP_CLOUD_DEVELOPMENT` | 5 errors "Usage of not released ABAP Platform APIs", for a design a person had approved as clean core level C | blocked, back to the agent |
| `DEFAULT`, the classic standard variant | passed for the class; for the CDS view SAP reported no processed object | incomplete, never passed |
| `DEFAULT` with `atcExcept: [DDLS]` | passed for the class, the view listed as left out | passed, on to the approval |

After the approval and the merge of the pull request, the same commit was delivered to the
development package `ZECF_T1` on a transport request ECF created, with the same checks and the
same result. The sandbox held nothing of the change by then, so the names were free.

What this showed: the default variant of a system can contradict a design that was approved,
so a project names the variant that fits its development (`atcVariant`). A variant can have
nothing for an object type, and ECF cannot tell that from a run that broke, so it stays
"not run" unless the template says the type is left out. Of the variants A4H has, none but the
ABAP Cloud ones processes a CDS view. Overruling a single finding with a recorded reason is not
built (point 39).

**What the hardening of 2026-12-25 added to the deployment.**

- *The development system is compared before it is written* (TEC-06, R10; requirements D70).
  For every object the deployment would write over or delete, it looks at what the system holds.
  In order is the version the change started from: the base of the branch, and where the branch
  took in its target since, the target as it was then. In order as well is a version whose
  changes the change contains. Anything else is a version that another change or a person in the
  system wrote since: the deployment is refused before anything is written, and the reason
  names the objects and what to do, update the branch and have it approved again, or bring the
  version of the system into git first. Source is compared part by part without its layout,
  objects written from values by their values, and a deletion with every part the earlier
  version had. An object the system holds under a name the earlier revisions do not have at all
  is written over, with a note in the report. A sandbox is not compared: ECF brings it to a
  commit and back whatever it holds.
- *A merged change that another one overtook is deployed from the target branch* (requirements
  D78, since 2026-12-28). The approved commit is tried first, as always. When it is refused
  because the system holds a version it did not start from, and its pull request is merged, the
  commit cannot be brought up to date any more. ECF then takes the objects of the change, and no
  others, as the commit of the merge holds them, or else as the head of the target branch does.
  The deployer is given the approved revision as well (`Plan.approved`) and refuses where writing
  would bring more than the approved change: for source, each line that is added to or taken from
  what the system holds has to be one the approved change adds or takes away, counted per part
  (`bringsOnly`); objects written from values, and what goes with a source, such as the settings
  of a table, have to be as approved. `Deployments` keeps the deployed commit, and the approved
  one in `approvedCommit`, so that a repeated step does not take the approved commit for the
  newer one and write over the other change. The record of the step stays with the approved
  commit and names the other (`deployedCommit`); its findings name their line in the message,
  since a line of the one is not the same line of the other.
- *The gate says before the merge that a branch was overtaken* (`srv/git/behind.ts`). At each
  reading of an open pull request that waits at its gate, ECF compares the branch with its
  target, and only when the target has commits the branch has not, what these changed. Files of
  abapGit count by their object: the test class and the class are one. The sentence follows the
  note of the gate, and is reported once per commit as the neutral check "ECF target branch". A
  provider that does not answer keeps the gate from nothing.
- *A step that ends early ends the deployment in order.* When the step is cancelled or its time
  has passed, the deployment stops where stopping leaves the system in order: before anything
  is written, between two objects, and before the activation. What it had written by then is
  taken back. From the activation on it goes to its end, because the system has changed for
  everyone; only the checks are left out.
- *The restore of a sandbox has a time limit of its own*, ten minutes, so that a check that ran
  out of time still brings its sandbox back.
- *What a failed deployment left behind is noted.* A deployment that failed after its
  activation leaves objects active or deleted, since nothing is taken back then. These are
  kept in `DeployedObjects` like those of a deployment that succeeded, so that no other run
  deploys over them unseen (RUN-13) and the run is known to have left them there.
- *No transport request for nothing.* A commit that changes no object of the system needs no
  transport request, and none is created for it.
- *A named transport request is asked for at the system* before it is kept: the action
  `nameTransport` refuses a request the system does not have or that cannot be used (409), says
  so when the system could not be asked (502), needs the key for deployments to that system
  (409 without it), and refuses a run that has ended (409). Since 2026-12-26 it answers with a
  warning, and keeps the name, when the request belongs to a feature whose check has ended: a
  deployment into it makes that check outdated (section 7.19).
- *Where the objects of a change may go.* The file `.abapgit.xml` is read from the protected
  branch and not from the change, since it says in which folder the objects are and how a folder
  stands for a package: a change that could write it could send its objects anywhere. A
  protected branch without the file fails the step. With the folder logic FULL, where the name
  of a folder is the name of a package, a folder of the change may stand only for a package of
  the project: the root package, one whose name begins with the root's and `_`, or one the
  manifest names under `folders`. The name of an object or a package must have the form of a
  name: letters, digits, `_` and `$`, after a namespace in slashes where there is one.

### 7.12 The generating step

Built on 2026-12-06 as work package 7, after spike SP-4 (section 12.6). An agent step with
`mode: generate` and `runs: runner` writes the change for a work item. Three parts work together.

**The backend** (`srv/runner`) carries the step out in two halves, because the work takes
minutes and happens elsewhere. Starting: it decides the branch, gathers the task, starts the
pipeline and notes the job. Taking: it reads the jobs at intervals (20 seconds by default), and
when a run of the pipeline has ended, takes its result once.

**The step program** (`packages/step-runner`) runs in the job. It depends on nothing but Node,
because it is copied beside the pinned workflow (section 11, point 65). It tests the sandbox,
starts the agent product as section 12.6 arrived at, reads how the run ended, collects the
change, and writes the result and the transcript.

**The two workflows** (`runner/github/workflows`) are what a repository needs on its default
branch: a caller that ECF starts, and the agent workflow it calls pinned by commit.

| Question | As built |
| --- | --- |
| Which branch? | The branch of the run's pull request when the run has one, else `ecf/<display id>-<title>` in letters every provider takes. A branch that exists is continued; a new one is created from the head of the governing branch when ECF commits, not before. |
| What is the agent given? | The role and the project knowledge of the template version, the documents of Cloud ALM the step names, the requirement, what the review of the requirement found, and from the second round what the code review and the system check found after the last change, each said to be about which commit. Text that people or checks wrote is fenced as material. ECF writes the request; the step program adds nothing to it. |
| How does the task reach the job? | As one input of the pipeline, packed. A task that is too large for an input fails the step with a sentence that says what to shorten. The inputs of a pipeline can be read by everyone who can read its runs: they hold the requirement, never a secret. |
| Which pipeline runs? | The caller on the default branch of the repository, whatever branch the change is for. A branch cannot bring its own pipeline. |
| Which result does ECF take? | Only that of the run it started itself, by the id the provider returned. The run must have been started by a dispatch, be the caller of the default branch, and have called the agent workflow of the repository itself at a commit the caller pinned; an installation can name the commit it expects (`ecf.runner.commit`), and the one repository that holds the workflows of all (`ecf.runner.repository`). What the job stored is fetched packed, compared with the digest the provider keeps, and unpacked within limits. The result must name the step and the commit ECF asked for. |
| What makes a change acceptable? | The run of the agent completed (section 11, point 62), its answer has the form, and the change passes the rules of section 7.4. |
| How is it committed? | As one commit by the App on the branch, only while the branch still points to the commit the agent worked on. The message carries the work item, the run, the stage and round, the model and the accountable person as labelled lines; what the agent wrote is kept on one line each, so that it cannot pose as one of them. |
| The pull request | Opened by ECF against the governing branch when the run has none, with what the agent says it changed, did not do and assumed, as plain text. An open pull request of the branch is taken over. ECF waits until the provider shows its commit in the pull request before the step counts, because the steps that follow judge the commit the pull request shows. |
| What is kept? | The job with its task; the invocation with product, model, turns, tokens and the product's estimate of the cost (AI-08); the record of the change with the commit, the files, the run of the pipeline and the commit of the agent workflow; and for a run that returned no change, what it left behind (section 11, point 62), with the account of the agent where its change was refused (point 101). |
| Repetition | Starting again for the same attempt starts nothing twice. Taking a result is claimed by one instance, and the commit ECF wrote is noted with the job before anything else, so that a repetition goes on after it. |

How a step fails, each with a reason a person can act on: the pipeline could not be started; the
run is not one ECF takes a result from; the job ended without a result; the result is none, or
for another step or commit; the run of the agent hit a limit or failed (the states of section
12.6); the answer has not the form; the change breaks a rule; the branch moved while the agent
worked. A developer retries, and the retry starts from the commit the branch then has.

The template delivered for this is `abap-generate`: implementation by the agent, code review,
approval in the pull request, and then the deployment of the approved commit to the development
system with the system's checks (section 11, point 77; as first built it checked in the sandbox
before the approval). A blocked review returns the run to the implementation, with the findings;
a commit a person adds is reviewed and not rewritten by the agent, because the review is a stage
of its own. When the development system does not take the approved code, the run returns to the
implementation as well: the agent then works on a fresh branch from the governing branch,
`<branch>-2` and so on, and its change gets a pull request of its own, because the first one is
merged.

**Checked on real systems (2026-12-06).** Requirement 3-107 of the test tenant asks for two new
methods in an existing class. A developer started the stage. The job ran on GitHub's runner
(20 seconds for the agent, 4 turns, 0.05 US dollars with `claude-sonnet-5-5`); ECF committed the
change of two files on `ecf/3-107-…` and opened pull request 9 of `consetto/test-repo`; the code
review passed it with two notes; the sandbox check deployed the class to A4H, where it activated
and its unit tests passed; the run then waited for the approval. On 2026-12-08 the product owner
approved and merged the pull request, and the run completed with the decision recorded for the
reviewed commit; the audit record verified. A first attempt showed two faults, both corrected and
covered by tests:

- The review passed the change and listed a design nobody had asked for as not reviewed, which
  counts as incomplete and sent the change back. The agent is no longer told of what the template
  does not ask for, and the form says that only parts of the change belong under "not reviewed".
- After ECF's commit of the second round, GitHub showed the old commit in the pull request for a
  moment, and the review judged that one. ECF now waits for the pull request to show its commit.

**A review that requests changes to the code** (since 2026-12-25, requirements D69). With
`onChangeRequest: { returnTo: implementation }` on the approval gate, as in the delivered
template `abap-feature`, the change goes back to the agent with what the reviewers wrote, as
the design does (section 7.13): the words of people who may approve at the gate, for the commit
the gate decided on, as material, with path and line and without a quote of the line. The task
goes through an input of a pipeline, which holds less than a request to a model: 30 remarks at
most, each cut at 1,500 characters, 20,000 in all, and a section that says what to repair is
cut at 24,000; what was left out is said. A request without a word fails the step before a job
is started and paid for. A request that no longer stands, because it was dismissed or its
reviewer approved since, starts no job either: the step succeeds, and the gate decides on the
pull request as it is. An agent that changes nothing for the remarks commits nothing: ECF says
so in the pull request, once, the step succeeds with that statement, and the run waits at the
gate for a person to change the code or a reviewer to approve it as it is. With findings of a
check to repair as well, an empty change stays a failure.

**Jobs nobody waits for, and jobs without a result** (since 2026-12-25). When the run was
cancelled or the time of the step has passed, ECF asks the provider to end the job of the agent:
it would spend up to its limit for a result nobody takes. A job that returned no result that
can be read says nothing of what it cost; its call is then reckoned at its cost limit, so that
a job that broke off does not cost nothing on paper and retries do not pass the limit of the run
unseen. A failure of the provider that passes, or its request to slow down, while the result of
an ended job is fetched does not fail the step: the result is read again at the next reading,
within the time limit of the step.

Not built: the report of the job with its identity token; a container image for the step; a self-hosted runner;
the unit tests without a system as a command for the agent while it works (ECF runs them after
the generation, section 7.15); the
tool for an agent to try its change in the sandbox (D46); storing the
transcript in ECF, which stays with the run of the pipeline for 30 days; providers other than
GitHub. A repository whose workflows live in another, private repository of the organisation
cannot fetch the step program with the token of the job: the workflows and the step program are
in the repository itself, or in one the job can read.

### 7.13 The design stage

Built on 2026-12-08, after the product owner decided two points anew (section 11, points 70 and
71). An agent step with `mode: generate`, the result `design` and an `artifact` in git drafts the
technical design for a requirement (SOL-01), and ECF proposes it as a pull request (SOL-03).

| Question | As built |
| --- | --- |
| Where does the agent work? | In the backend, like the reviews. A design is one text file: it needs no commands, no sandbox and no job. |
| What does it read? | The role and the project knowledge of the template version, the documents of Cloud ALM the step names, the requirement, and what the review of the requirement found. Through tools that only read: the repository as the governing branch has it, and with `sapSystem: read` the SAP system of the project, to see which objects exist and what is released. A design that exists for the work item is given as material. |
| What does it answer? | A form with every part a design needs: summary, solution, objects with what happens to each, data model, interfaces, authorisations, test approach, alternatives, open points, assumptions. An answer that lacks a part is no design, and the step fails. |
| The file | ECF writes it from the answer, as Markdown with the same parts in the same order for every design, at the path the step names (`docs/design/<display id>.md` in the delivered template). The step may write this file and no other, and never one that governs the process. |
| Branch and pull request | `ecf/<display id>-<title>-design`, created from the head of the governing branch; one commit by the App with the labelled lines of section 7.12; a pull request against the governing branch that says what the design proposes, its open points, and that merging approves it. |
| Approval | The gate of the stage is the pull request: a person with the role the template names approves the commit and merges. Reviewers comment on lines or change the file there first; the approval then has to be for the commit that is merged. Closing without a merge stops the run. ECF never merges. |
| A review that requests changes | With `onChangeRequest: { returnTo: design }` on the gate, as in the delivered template, the design goes back to the agent (requirements D67). The step reads the reviews given for the commit the pull request points to by people with the role of the gate, and what they wrote: the text of each review and what stands at lines of files (`remarks` of the git port). The agent gets the design as the branch has it, a rule of ECF for the rework, and those words as material, each with its line and what the line reads; reviewers are numbered, not named. Words of anyone else do not reach it. It answers with the whole design; ECF commits it on the same branch and brings the description of the pull request up to date. The request was for the commit before, so the gate waits for a review of the new one. The remarks are read for the commit the gate decided on, also when the branch got another commit since, which nobody reviewed. Only a request that still stands counts: when it was dismissed, or its reviewer approved since, nothing is reworked and nothing committed, and the gate decides on the pull request as it is. A request without words fails the step, with what a reviewer has to do before a retry. An answer that changes nothing is not committed: ECF says so in the pull request, once, and the run waits at the gate. The stage is entered three times at most (`maxRounds`). Without `onChangeRequest` a request for changes stops the run; the pull request says which of the two holds. |
| One pull request at a time | When a pull request passes its gate by being merged and the run goes on, ECF sets it aside with the stage and the approved commit, and the run is free for the next. The code's pull request is opened on a branch of its own, from a governing branch that now holds the design. |
| The code after it | The generating step names the design with `design`. The agent is told to implement what the file says, to follow it where it and the requirement differ and to say so, and not to change it; a change to it would be refused, because the file lies outside the folders of development objects. Without the file at the commit the step fails. The code review reads the same file (section 7.10). |
| Repetition | The answer of the agent is kept before anything is committed. A step that is carried out again commits that answer and asks no agent again. The kept answer holds only while the branch is where the agent read it, or its newer commit is that answer itself or left the design file as the agent read it; when somebody changed the file in between, the agent is asked again with the file as it is, since the kept draft would undo that change without a word. |

The template delivered for the whole chain is `abap-feature`: requirement review with approval in
Cloud ALM, design, the feature in Cloud ALM (section 7.14), implementation, code review, approval,
and the deployment of the approved commit to the development system (section 11, point 77). It
is the standard template of section 10.1.

**Checked on real systems (2026-12-08).** Requirement 3-108 of the test tenant asks for a new
class. Set to "Ready for Approval", it started a run; the review found it ready for development
and was written to the requirement; the approval was set in Cloud ALM. A developer started the
design stage. The agent looked four things up in A4H, among them that the exception the
requirement names is released, and answered for 0.34 US dollars; ECF committed
`docs/design/3-108.md` and opened pull request 11 of `consetto/test-repo`. The product owner
approved and merged it; ECF set it aside and the run waited for the implementation to be started.
The generating agent then wrote the class, its tests and its properties file to the design, in
a job of 22 seconds for 0.07 US dollars; ECF opened pull request 12 for the code; the review,
which read the design, passed it with two notes; the sandbox check created the class in A4H,
where its unit tests passed. The four calls of agents of the run cost 0.75 US dollars together. The
product owner approved and merged pull request 12, and the run completed, with a decision for
each of its three gates: the requirement in Cloud ALM, the design and the code in their pull
requests. The audit record verified.

Not built: an AI review of a design (SOL-02); a rework from what is said in the conversation of
the pull request outside a review, or from comments of people who may not approve; the document
in Cloud ALM for each approved design (SOL-04, SOL-05); the feature in Cloud ALM that follows from
it (SOL-06); a design kept elsewhere than in git.

### 7.14 The feature of a run

Built on 2026-12-08 (section 11, points 73 to 76). In Cloud ALM transport requests and
deployments hang on features, not on requirements. A step of the type `cloud-alm` with the action
`create-feature` settles which feature a run works for; in the delivered template it is a stage
of its own between the design and the implementation.

| Question | As built |
| --- | --- |
| Which feature? | In this order: the one an earlier run created for the requirement; the one a person linked to it, when exactly one is linked, since people can create features in Cloud ALM at any time; a new one. With several linked features the step fails and names them, and a developer names one for the run (`nameFeature`), which lets the step run again. A run for a feature works for that feature. |
| How does ECF know its own? | By an external reference it gives the feature when it creates it, made from the id of the requirement. It looks for that before it creates, so that a step carried out again, or a later run for the same requirement, creates no second feature, also when the link to the requirement was removed in between. |
| What goes into a new feature? | The title of the requirement; a description with the summary of the approved design, as text, saying where the design is; priority, release and scope of the requirement where it has them; links to the design's pull request and to the run in ECF. Status and responsible person are left as Cloud ALM sets them. ECF then links the feature to the requirement. |
| What does ECF write later? | The pull request of the code as a further link, once it exists. No comment (D26). |
| The status | Once a deployment of the run has put code on a transport request, ECF sets the feature to "in implementation" (`IN_REALIZATION` in the interface), when it is in a status before that. A feature that is there or further is left alone, and ECF moves a feature no further. A deployment that needs no request, as to a sandbox in a local package, changes nothing. When Cloud ALM refuses the status, the run notes it and goes on. |
| What does the run keep? | The feature with its display id, where it came from, and when ECF set it to "in implementation" (`/odata/v4/run/RunFeatures`). |

Checked on the test tenant on 2026-12-08, before building: a feature is created with its
external reference and links in one call and comes back in the status `CREATED`; linking it to a
task twice is refused, so ECF looks first; the external reference is found again by its id; a
link to a feature may have any address, where a link to a task must be `https`; a feature goes
from `CREATED` to `IN_REALIZATION`, not back, and not from `CREATED` to `IN_TESTING`.

**Checked on real systems (2026-12-08).** Requirement 3-109 of the test tenant ran through a
variant of the delivered template that checks in the development system. After the design's pull
request 13 was merged, ECF created feature 6-36 with the summary of the design, its marker and
the links to the design and the run, and linked it to the requirement. The code's pull request
14 was added as a link when ECF opened it. The system check deployed the new class to the
development role of A4H on transport request A4HK900181, and the feature then stood in
"In Implementation" in Cloud ALM.

Not built: features that are linked to a requirement through one of its user stories, which
Cloud ALM also allows and ECF does not follow yet (point 76); reading the transport request of
the feature from Cloud ALM instead of having a developer name it; any status after "in
implementation", which belongs to deployment and tracking; user stories and library entries that
follow from a design (SOL-06, release 1). Since 2026-12-22 the check of a tested feature reads
the transport requests of a feature from Cloud ALM (section 7.19); for the deployment step a
developer still names the request.

### 7.15 Checks without a system

Built on 2026-12-09 (section 11, points 78 to 85; requirements D54). A check step with the target
`offline` runs the checks that need no SAP system: `abaplint`, and `unit-tests`. They are there
for every project, also for one without a sandbox, and they come before anything is paid for and
before anyone is asked: in the delivered templates they are the first step of the review stage.

| Question | As built |
| --- | --- |
| Where does abaplint run? | In the backend, on a thread of its own with a limit for time and memory. It reads the files of the commit and executes nothing of them. The package `@ecf/abap-checks` wraps `@abaplint/core`. |
| Where do the unit tests run? | In a job of the pipeline of the git provider, because they execute code of the change. ECF starts `ecf-check-dispatch.yml` on the default branch, which calls `ecf-check.yml` pinned by commit, and reads the run as for the agent job (section 7.12): only a run it started, with the pinned workflow, for this step and this commit. The job has no secret, a token that only reads, and runs the tests without network and without anything to write to. |
| How do the tests run without a system? | The step program translates the classes with the abaplint transpiler onto the open-source library `open-abap-core`, both pinned, and runs each test method by itself with a program of its own, so that one test that cannot run stops no other. A failed assertion is a failed test. Anything else that goes wrong, such as a type or class the library does not have, makes the test "not run", with the reason. A test the job never reported is "not run" as well. |
| Can a change write the result of its own tests? | The tests run in one process with the program that reports them, so the change gets no JavaScript into that process (section 11, point 132). A commit in which a source names `@KERNEL`, with which the library hands JavaScript to the transpiler, is not translated and none of its tests run. The process is started so that no text runs as program code: the runtime would run a condition given as text (`LOOP … WHERE (text)`) as JavaScript, so a test that reaches one is "not run", with the reason. The lines of the report start with a mark that is made for each run and handed to the program on its standard input, before anything of the change is loaded; it is in no file. What remains is in section 8.7. |
| What counts? | Of abaplint: findings in files the change touches, at their lines. What it finds in other files is a number in the result. Of the unit tests: every failed test of the revision, since a change can break the test of another class. The severities that block come from the template (`blocking`, by default errors). |
| What could not be checked | A check that did not run at all, such as abaplint with a configuration it cannot read, makes the result incomplete, which stops the stage (COD-08). A single unit test that needs a system is listed as not run and does not stop the stage, unless the template says `notRun: block`. Neither is ever shown as passed. The record names the unit tests as `passed` only when a test ran and passed: where none could run they are `not-run`, and where the code has none `no-tests` (since 2026-12-25; before, code without tests read as passed). The check of a tested feature notes an object without unit tests as a finding for information (section 7.19). |
| Which configuration? | `abaplint.json` of the governing branch, whatever the change makes of the file. A repository without one is checked with the configuration delivered with ECF (syntax and the rules that find real faults), and the result says so. |
| The order | abaplint first. When it blocks, the unit tests are not started: code that does not parse is not worth a job. |
| What people see | The check "ECF offline check" at the commit of the pull request, with the findings at their lines, the table of the checks, what was not run, and a link to the run. It says that no AI agent took part. |
| What the run keeps | One record per commit (kind `offline-check`), in the finding format the system's checks use, with the rule added (`Finding` in the core). |
| What follows | Passed: the next step, in the delivered templates the AI review. Blocked or incomplete: the gate of the stage returns the run. For code of an agent the run goes back to the generation, and the next job gets the findings under "To repair", without an AI review having been paid for. For a pull request of a person the run waits for a commit, and the commit sends it through the check again. |

The job of a check is noted like the job of an agent (`RunnerJobs`, with its kind). The setting
`ecf.runner` names the two workflow files and, optionally, the commit of the check workflow this
installation expects.

**Checked on real systems (2026-12-09).** On the test repository, with the unit-test workflow
installed and pinned: a pull request by a person with a variable that is not declared was blocked
by abaplint, at the line, and no job was started. Its second commit passed abaplint and failed a
unit test in the job ("Expected '5', got '50'"), shown at the line of the test method. Its third
commit passed, with one test of an older class listed as not run ("Void type: INT4_TABLE"), and
only then did the AI review run. Requirement 3-111 of the test tenant then ran through the
template `abap-generate`: the agent's class and its tests passed the checks (28 tests passed, 2
not run for the same missing type), and the AI review followed. After the approval and the merge
of pull request 18, ECF deployed the class to the development role of A4H on transport request
A4HK900185, where the syntax check and all its unit tests passed, also the one that could not
run without a system. A job needed under half a minute, of which the tests took seconds.

Not built: the ABAP cleaner (point 85); an export of the findings in a standard format such as
SARIF (point 84); test coverage; unit tests for anything but classes; a container image for the
job; stopping the job at the provider when its run is cancelled. What the library does not have
stays unchecked without a system, which the result shows test by test; the system's checks after
the approval, and before it where a project has a sandbox, close that gap.

### 7.16 The UI of the first milestone

Built on 2026-12-09 (section 11, points 86 to 94; requirements D55, UI-05 to UI-08, UI-10, UI-12,
UI-17). One application, `app/ecf`: Fiori elements for OData V4 on the run service, in
TypeScript, with one page of ECF's own for the diff.

| Part | As built |
| --- | --- |
| Frame | The mark and the name of ECF, the two entries "My work" and "Runs", who is signed in, and "About", which says what ECF is, who is behind it (point 125) and that it is no SAP product. The light or the dark Horizon theme, as the browser says. |
| My work | A list report on the runs with two views: "For me" and "All waiting". A run waits for a person when a stage is to be started, a gate waits for an approval, a commit is awaited after a block, a step failed, or the run is paused. The list says what is asked, the detail of it (why a step failed, how far the approval of the pull request is), since when, and until when. |
| For me | The run waits for the person who asks when they hold the role that can act (a developer starts, repairs and resumes; a reviewer approves) or are accountable for its stage. The backend answers a filter on that for the signed-in person. |
| Runs | A list report on all runs with filters for status, template and project, and "Start a run" with a value help over the work items ECF has read. |
| Page of a run | An object page: what the run is at and waits for, its template, project and times, links to the work item in Cloud ALM and to the pull request, and sections for steps, stages, results, AI agents with their cost, jobs of the pipeline with links to their runs, deployments, earlier pull requests, decisions and the history. A result opens on a page of its own with its content. |
| Actions | The actions of the run service as buttons in the header. A button is there only when the action is possible in the state of the run and for the role of the person; the backend says so with each run it returns, and refuses the action anyway when it is called without the right. |
| Staying current | While the run has not ended, the page is in front and no dialog is open, the page asks every 15 seconds how many events the run has, and reads itself again only when that number moved (since 2026-12-26; before, it read all of itself every time). After 15 minutes without input of the person it asks no more, as the bell and the numbers of the home page do: a page left open must not keep the session alive for ever. |
| The change | A page of ECF's own with the editor of spike SP-5. At the left the files of the pull request, those with findings first; at the right the file before and after, side by side or unified; a file that is new or gone in one column. Findings of the offline check, the AI review and the system check lie at their lines: a mark in the margin, a tint, the text in a row under the line. Findings without a place are listed beside the files. "Next finding" and "Previous finding" go through all files. |
| Where the change comes from | `Runs(<id>)/change()` reads the pull request of the run, or the last one it had, at the commit the checks judged, against the commit it left its target at, from the git provider at that moment. ECF keeps no copy of code. Findings are those of the latest record of each kind about that commit; where a record is about another commit, the page says so. |
| Addresses | `/runs/<id>` leads to the page of the run; with `path`, and `line`, to that place in the change. The offline check and the system check write each finding in the pull request as a link to its line. |

**What the backend adds for it.** The run has two new columns, when it last moved and who is
accountable for its stage. The view of the run service adds what is asked and of which role, the
status in words and its colour. Per read, the backend fills in what the database does not hold:
the title of the work item, its address in Cloud ALM, the detail of what is asked, the time
limit, and what the person may do. `ecf.cloudAlm.links.task` and `.feature` name the address of a
work item where the default does not fit.

**How it is built and served.** `npm run ui:build` writes `app/ecf/dist`: the TypeScript as UI5
modules (Babel with the UI5 preset), one bundle of the component so that the page asks for few
files, and the editor with its worker as browser modules (esbuild). UI5 itself comes from SAP's
delivery network at a pinned long-term version. Where `app/ecf/dist` lies beside the backend, the
backend serves it under `/ui` with the content security policy of section 12.7; on BTP the
application router is to serve the same files under the same policy (package 11).

**Tests.** Integration tests cover what the backend adds. Four tests drive the UI in Chrome
against the backend with stand-ins (`npm run test:ui`): the work list by role, an action on the
page of a run, the change with a finding at its line, and that the policy refuses nothing. They
are not part of `npm run check`: they need Chrome and SAP's delivery network. With the pages of
section 7.17 there are thirteen in `test/ui/ui.test.ts` (as of 2026-12-26): also the home page,
the settings and the project selector, requirements, features and pull requests, notifications,
the administration, the audit record, the message of the frame for a person without a role or
a backend that does not answer, the language and the formats with a run that moves, and who is
offered the start of a run. What of the UI needs no browser is tested with the unit tests of
`npm test` (`test/unit/ui-*.test.ts`): the modules that call the backend, hold the session and
the person and stop the polling, the cells of the export of the audit record, and the texts:
every text a view, the manifest, an annotation or a page names is defined, and none is unused.

**Looked at with real data (2026-12-09).** Against the development database with the runs of
the earlier tests: both lists, the page of run 3-111 with its five steps, pausing and resuming a
waiting run, the value help with the 148 work items, and the change of pull request 18, read from
GitHub, with the two findings of the AI review at line 32.

Not built: the home page with tiles, the project selector in the header and saved views (UI-03);
sign-in through the application router (point 92); titles of work items in the value help and in
searches, since ECF keeps them inside the fields it read; the review view for requirement and
design (UI-09); ordering by relevance and summaries in the change (UI-11); the comparison of two
iterations (UI-13); translations; a link from a finding of the AI review in the pull request to
its line. The product owner confirmed on 2026-12-09 that the default address opens a
requirement in Cloud ALM; the default address of a feature is not verified.

Since built (section 7.17): the home page with tiles, the project selector in the header, the
page of a requirement with its review, and sign-in through the application router, which the
first installation on BTP used (section 11, point 144).

### 7.17 The UI after the first milestone

Decided on 2026-12-10 (requirements D58; section 11, points 102 to 108) and built in four
slices, each shown to the product owner before the next.

**Slice 1: home page, settings, project scope (built on 2026-12-10).**

| Part | How it is built |
| --- | --- |
| Home page | A page of ECF's own in the Fiori elements application (`ext/Home`), at the empty address. A tile per area with a number: "My work" shows what waits for the person and, below, what waits at all; "Runs" shows the runs that are not ended and how many failed. The numbers come from one function of the run service, `overview()`, which counts over the same view of the runs the lists read, so a tile and the list behind it agree. They are read again every 30 seconds while the page is shown. The work list moved to `#/Work`. Tiles for requirements, features and pull requests come with their slices. |
| Header | The mark and name of ECF, the entries, the project selector, and the person as an avatar with their initials. The avatar opens a menu with the name, the roles, "Settings" and "About", as in Cloud ALM. |
| Settings | A dialog with areas on the left; so far "Appearance" with the theme: as the device, light, dark, high contrast black, high contrast white (UI-02). A choice shows at once and is kept on "Save". |
| Where a choice is kept | In ECF, per user (`UserSettings`: theme and project), written with `saveSettings` and returned by `me()`, so it follows the person to another browser. The browser keeps a copy of the theme only so that the page does not start in another one. |
| Project scope | The selector offers "All projects" and the connected projects. The UI names the chosen project in a header of every request, `ECF-Project`; the backend narrows lists and numbers to it. One run read by its key is shown whatever the selector says, so that a link never leads nowhere. A request without the header is not scoped, so other clients of the interface see what they saw. The scope only narrows what a person may read anyway. |

**Slice 2: requirements (built on 2026-12-10).**

| Part | How it is built |
| --- | --- |
| The list | A Fiori elements list on `Requirements`, a view of the run service over the stored work item states of type requirement, joined with the latest run of each. Two tabs with counts: "With ECF activity" and "All". Filters for project, status, approval and the state in ECF, and a search. It follows the project of the header. |
| Columns for the list | The stored state of a work item keeps title, status, sub-status, approval state, priority and assignee as columns beside its fields, so that the database can filter and sort; the reader fills them at every read, and at start-up for states stored before. |
| Names of Cloud ALM's codes | Kept in one place, the view: the sub-status where Cloud ALM gives one, the approval state and the priority, each in words, and the code itself where ECF knows no name. The names are Cloud ALM's, as far as the tenant returned them on 2026-12-26; the others are those of SAP's description of the interface. No colour is given to a Cloud ALM status (UI-04). |
| The state in ECF | From the latest run of the requirement, in plain words: in work, waits for approval, waits for a change, needs attention, done, stopped. Coloured as the runs are. |
| The page of a requirement | A page of ECF's own (`ext/Requirement`), fed by one function, `Requirements(<id>)/page()`. For people who are not technical, in this order: what it is (title, status, approval, priority, project, link to Cloud ALM, when ECF read it); where it stands (one sentence saying what is asked of whom, a line of the stages of the template with their state, and a note when it waits for the person who looks); what the review found (verdict, summary, open questions, points to clarify, the recommended way to meet it, and the rest folded away); the description from Cloud ALM with documents and links; the features; and, folded away for the project team, the runs. |
| What is read when | Status, approval and priority are as ECF last read them, with that time shown. The description, documents, links and linked features are read from Cloud ALM when the page is opened. When Cloud ALM cannot be asked, the page shows what ECF has and says what is missing. |
| Read-only | Nothing of the requirement can be changed here (point 104). A developer can start a run when none is active. |
| The tile | "Requirements" on the home page: how many are in work in ECF, and how many there are in all. |

Not built in this slice: the names of the assignee (ECF holds the id only) and user stories.

**Slice 3: features and pull requests (built on 2026-12-10).**

| Part | How it is built |
| --- | --- |
| The list of features | A Fiori elements list on `Features`, a view over the stored work item states of kind feature, joined with the latest run that works for each. Tabs, filters and search as for requirements. |
| The runs of a feature | The runs that noted the feature (the feature step of a template), and every other run for the same work item: a change that follows for a requirement belongs to its feature also when its template has no step for the feature. With a requirement that has several features, its runs are shown with each. |
| The page of a feature | A page of ECF's own (`ext/Feature`), fed by `Features(<id>)/page()`: what Cloud ALM says, the requirements it is for (each a link to the page of the requirement, and back from there), the code, where it is deployed, its pull requests, the description, and the runs folded away. Where the feature stands is what the list says of it, read from the same view. |
| The code | The files of the pull requests of the feature's runs, each compared with where its branch left the target; ECF knows no other code of a feature (point 106). A file is shown as the main branch of the project holds it, read from the git provider when it is opened (`file(path)`); ECF keeps no copy. Its versions are the commits of that branch that changed it, newest first, at most 30, read with the new `history` of the git port. A pull request that is open comes first as a version the branch does not have yet. Any version can be shown, alone or beside another (`version(path, commit)`), in the editor of the diff view. Only files of the feature can be asked for. |
| Where it is deployed | Per system the last deployment of the feature's runs that wrote: the commit, the transport request and the time. A sandbox that was restored since is shown as "checked there and removed again". |
| The list of pull requests | A list on `PullRequestList`: the pull requests of ECF's runs, the one each run has now and those it had before, each once, for the run it was last attached to. Tabs "Open" and "All"; the number opens the pull request at the provider, the work item opens the run. With the state, how ECF's checks counted, and what the run asks of whom. |
| Pull requests of ended runs | ECF read a pull request only while its run lived, so one that was open when its run ended stayed "open" for ever. The scheduled reading now also asks the provider what became of such pull requests, at most 20 in a pass, until each is merged or closed. |
| Tiles | "Features" (in work in ECF, and in all) and "Pull requests" (open, and in all). |
| Navigation | Every step inside the application goes through the navigation of Fiori elements (`nav.ts`): the framework keeps its own account of the browser's history and rewrites it. The pages of ECF's own are not bound to an entity (`contextPattern: ""`), or the framework waits seven seconds for data nobody asks for. A step that follows another within half a second is held back for that time: a page of ECF's own that is shown again needs a moment before the framework counts it as shown, and a step away within that moment left the next list without its data. A step the framework has not taken after a second and a half is taken by the browser: called while the application starts, the navigation of the framework can wait for an event that does not come. Every step keeps the page before it in the history, so that "Back" and "Forward" go through the pages a person visited, and a page's own arrow does the same; from a page opened by its address the arrow leads to the list above it (point 151) |

Not built in this slice: the names for the status of a feature beyond "Created" and "In
Implementation" (other codes are shown as they are), the files of a feature whose code did not
go through ECF, and reading all pull requests of the repositories (point 107). Since then the
view also names "Not Planned", "In Testing" and "Successfully Tested", and shows a code it has
no name for in a readable form, `SOME_CODE` as "Some code". Since 2026-12-26 the names are
Cloud ALM's own for every status: for a feature the seven of its list of feature statuses, read
from the tenant (`CREATED` is "In Specification", `APPROVED_FOR_DEPLOYMENT` "Ready for
Production", `CONFIRMED` "Deployed"); for a requirement the names the tenant returned
(`CREATED` is "In Refinement", `TO_BE_APPROVED` "In Approval") and, for the statuses no
requirement of the tenant was in, the names of SAP's description of the Tasks API.

**Slice 4: notifications (built on 2026-12-10; point 103).**

| Part | How it is built |
| --- | --- |
| What a notification is | Nothing that is kept: it is read from the state of the runs when it is asked for (`notifications()`), and it is gone when its run has moved on. So there is nothing to clean up, and nothing can tell of a state that no longer holds. |
| The kinds | `waiting`: something is asked of the person, an approval, a start, a change. `failed`: a run they answer for failed. `due`: the time limit of what waits for them ends within 48 hours, or has passed. "For the person" means what it means in the work list: they are accountable for the stage, or hold the role that can act. Since 2026-12-26 also `outdated`: the check of a tested feature went outdated (section 7.19), for who is accountable for the run that made the check or holds the role that steers it. It is read from the check, not from the state of a run, opens the page of the feature, goes by the switch of `waiting`, and is gone when the feature was checked again, or after 14 days. |
| New or seen | ECF keeps per person which notification they have seen in which state (`NotificationsSeen`: run, kind, and since when). A run that comes back to a state is new again. Opening the bell notes everything shown as seen. |
| The bell | In the header, with the number of new notifications; it asks again every minute. Its list shows the work item, what is asked or what happened, and since when; a press opens the run. |
| The settings | A second area, "Notifications", with a switch per kind, kept per person (`UserSettings`). A kind that is switched off is not told and not counted. |
| Not built | Email and other channels outside the UI (RUN-06) follow with the deployment; as of 2026-12-25, after the first deployment, they are not built. A notification tells of what waits now; it is no history of what happened. |

**The page of the system admin and the process admin (built on 2026-12-11; point 118; UI-15
and the activation part of UI-14).** Until then everything on it was a call to the backend, which
on BTP needs a token of the person.

| Part | How it is built |
| --- | --- |
| Where | One page, `#/Administration`, behind a tile of the home page that only system admins and process admins see. The services check the role themselves; the page only hides what a person may not do, and says so to who opens it by its address |
| Projects | The connected Cloud ALM projects with their repository and branch, their two SAP systems, their active templates and how the reading of Cloud ALM is doing. A system admin connects and disconnects a project, sets its repository (the page then says how the branch is protected) and names its systems from those the installation is connected to |
| Process templates | A process admin chooses among the templates the project's repository or the installation has, has one checked, and activates or deactivates it. What the check finds is shown as the backend says it |
| Accounts at the git provider | Whose approval in a pull request counts: login, number of the account, person and roles. The system admin types the number; ECF does not look it up (point 118). Since 2026-12-25 ECF asks the provider for the account of that number when it is mapped, refuses a number the provider does not have, and keeps and shows the login the provider gave (section 7.9) |
| Agents | The switch that stops all agents, with a question before it is used |
| Connections | Read-only, from `installation()` of the system admin's service: Cloud ALM and whether ECF writes there, the git provider and whether it takes deliveries, the model, each SAP system with what ECF may do there, and the address of ECF. No key and no address of a system is in the answer |
| Changing calls | All changing calls of the UI go through one helper (`call.ts`). On BTP the application router takes a change only with a token it handed out before; the helper fetches it when the router asks for it. Before, the calls the UI made itself (settings, notifications seen, start of a run) would have been refused there |
| Work of the backend | On the same page, for system admins: the scheduled tasks and the steps that wait in the queue, each with when it is due, whether it is planned, being carried out, overdue, tried again or parked after ten attempts, and the reason of its last failure (`QueueMessages`). Read-only |
| Not built | The remaining parts of UI-14 and UI-15: a list and comparison of template versions, roles, budgets. A process admin who is no system admin sees the projects by name only |

**The audit record (built on 2026-12-11; point 119; UI-16).** One page, `#/Audit`, behind a tile
only auditors see.

| Part | How it is built |
| --- | --- |
| Is the record as it was written? | The outcome of the last verification: intact with the number of events and the hash of the newest, or broken with the place and the reason; who had it verified and when. "Verify now" has the whole record verified (`verify` of the auditor's service) |
| The events | Newest first, 50 at a time: number, time, who, what, about what, details. A search over action, person, subject and details; the address can carry it (`#/Audit?search=<id of a run>`), so that the history of one run is one address. A press on an event shows all of it, with its hash and the hash of the event before |
| Export | The events that match the search, oldest first, as a CSV file with every column of the record, hashes included. Built in the browser from what the service returns; at most 100,000 events |
| Not built | A link from the page of a run to its events; an export in another format; forwarding to a system outside (GOV-09) |

**The frame and the home page (rebuilt on 2026-12-12; point 121).** The look follows SAP Cloud
ALM's launchpad, in the colours of the theme the person chose.

| Part | How it is built |
| --- | --- |
| Frame | Two rows instead of one. On top the mark and the name of ECF, at the right the project, the bell and the person. Below the entries, in the larger bold type of a launchpad, the first one in line with the mark. A column of flex boxes (`shell/init.ts`), no page header of UI5, whose heights cannot be changed |
| Home page | A welcome in the plain heading of the theme, with one sentence that says what waits for the person and what failed, from the numbers the tiles show. No background of its own |
| Tiles | UI5's own tile (`sap.m.GenericTile` with a number), as Cloud ALM's launchpad has it. A tile of ECF's own with a colour per area was built on 2026-12-12 and taken back a day later as too much (point 123). UI5 writes the name a screen reader reads when the tile is drawn; a number that comes later changed only what was seen, so the tiles are drawn again when the numbers arrive |
| Headings of the lists | Each list is headed by what it lists ("Runs", "My work"). Fiori elements shows the name of the application above a list without saved views, the same on every list, and has no setting for another text: an extension of the list pages (`ext/ListTitle`) sets it |
| Lists are current | The framework keeps the page of a list alive and shows what it read the first time. The same extension reads the list again when a person returns to it, by whatever way, so that a run that was started or ended meanwhile is right (point 148) |
| Lists after a reload | The search, the filters and the tab of a list are there again when the page is loaded again, also when that happens for a new sign-in. They are kept in the tab of the browser for the person who set them (`kept.ts`); signing out deletes them (point 153) |
| Where a page begins | The framework shows a page it kept where it was left. A page that is opened, by a list, a link or the bell, begins at its top; on the way back in the history it stays where it was (`arrival.ts`). The direction of the browser's history says which of the two it is (points 149 and 151) |
| Choosing the pull request to attach | The dialog "Attach a pull request" offers the open pull requests of the repository of the project that go into its branch, as a list to choose from: the number with the title, the branch and who opened it. The list is an entity of the run service (`OpenPullRequests`), named as the value list of the parameter and filtered by the project of the run. ECF reads the list from the git provider when it is asked for, the hundred changed last, and keeps it in a table of its own, so that searching and sorting work as for every list; one reading serves the reads of fifteen seconds, because a list that fills while a person types asks many times. Whether a pull request can be attached is still decided when it is attached, from what the provider says then. The button is an action of the page's own (`ext/RunActions`): it looks first whether there is a pull request to choose, and where there is none it says so, with the repository and the branch, instead of opening a list with nothing in it |
| Not changed | Otherwise the lists and object pages of Fiori elements, and the pages of ECF's own below the frame |

**A Markdown file as a page (built on 2026-12-12; point 122).** On the page of a feature a
Markdown file, such as the design an agent drafted, is shown formatted; a switch "Formatted /
Source" changes to the text, and the choice holds for the next file. Compared with another version
it is always the source, because a comparison is of lines.

| Part | How it is built |
| --- | --- |
| Formatting | `marked` turns the text into HTML, in a browser module of its own (`editor/markdown.js`) that the page loads when a person first looks at a Markdown file |
| HTML in the file | Shown as the text it is and never parsed. A browser reports an event handler to the content security policy when it parses one, also where it would never run |
| What Markdown becomes | Goes through `DOMPurify`: no script, style, form or frame. A picture becomes its description, because the page loads nothing from elsewhere. A link to the web opens in a tab of its own; a link into the repository or to a place in the page is text, since it would be read as an address of ECF |
| The libraries | `marked` 14.0.0 (MIT) and `dompurify` 3.4.17 (Apache 2.0 or MPL 2.0), the versions the diff editor already brings |
| Not built | The formatted view for the files of a run's change, for artifacts, and for a comparison of two versions |

**Text from data in controls the UI creates in code (found on 2026-12-11).** UI5 reads a text with
curly braces that is handed to the constructor of a control as a binding to a model, not as text.
The details of an audit event are JSON, and the name of a project or the title of a work item is
whatever someone typed in Cloud ALM: the page then asked the backend for a path of that name and
showed "page not found". The rules the UI follows since:

- A text from data that goes into the settings of a control is escaped first (`plain.ts`), or it
  is set through the setter of the control, which reads nothing into it.
- No text from data goes into the title of a dialog: UI5 reads that title once more inside, also
  when it was escaped. The dialog shows such a text in its content.
- Texts bound from a model and the message of a message box are safe as they are.

The browser tests carry braces in the name of a project and in the title of a work item, so that
every page that shows them is tried with them.

Fiori elements derives the binding of a page from the pattern of its route; a list at an
address that is no entity set, such as `#/Work`, needs `contextPattern: ""` on its target, or
the framework asks the backend for a resource of that name.

**What the hardening of 2026-12-25/26 changed in the UI and in what it reads.**

| Part | As built |
| --- | --- |
| The state of a run | One vocabulary in every list, tile and page: "Waits to be started", "In work", "Waits for approval", "Waits for a change", "Needs attention", "Paused", "Done", "Stopped". The lists of runs, requirements and features filter by these words (`RunStates` of the run service). Since 2026-12-26 the list of features has one more, "Check outdated", for a feature whose latest check a deployment made outdated while no run for it is under way (section 7.19) |
| The title of a run | A column of the view of the runs, taken from the work item as ECF last read it, so that the lists search, filter and sort by it in the database. Before, the backend filled it in for each read |
| Columns the backend fills in | What is in no table, such as the address in Cloud ALM or what the person may do, is annotated as not filterable. A caller who filters by such a column all the same is answered with 400 and a sentence, in place of an error of the database |
| Fixed lists | `WorkItemKinds`, `SystemRoles` and `RunStates` are lists of codes and names, in no table and the same for everyone: whoever may call the run service reads them, whatever project they reach. They feed the dialogs of `start` and `nameTransport` and the filters |
| What is asked at a pull request | `RunPullRequests.waitsFor` says what the pull request of a run still waits for, `approval` or `merge`, as the reading of the pull request noted it. The view makes "Merge the pull request" of an approval that only lacks the merge, "Approve the merged pull request" of a merged one that still waits, and "Approve and merge" otherwise, in the same words in the list of runs and the list of pull requests |
| Starting a run | "Start a run" is offered only to requirement engineers and developers, who may use it; the service refuses everyone else as before |
| Lists | Every list of ECF's own pages shows all its rows: projects, accounts, the people of a team, the files and findings of a change, the files of a feature. A list of a model stops at a hundred unless told otherwise, which it now is |
| Language and formats | The texts of ECF are English only, so UI5 is told to speak English too; dates and numbers follow the format of the browser |
| No role, or no answer | A person who is signed in and has no role of ECF gets a page of the frame that says so and whom to ask. When the backend does not answer at the start, the page says that this may pass, with "Try again". Before, both showed an empty frame |
| The administration: choosing | A system admin chooses the Cloud ALM project to connect, the repository of a project and its branch from lists: `cloudAlmProjects()`, `repositories()` and `branches(repository)` of the system admin's service. Each answers 503 when the connection is not configured and 502 with a sentence when Cloud ALM or the git provider cannot be asked; the id or the name can still be typed then. Emptying the repository of a project disconnects it, after a question |
| The administration: what it shows | The column for the reading of Cloud ALM shows a warning when work items were left out as unreadable (section 7.2). The answer to connecting a project carries the note of a new baseline as a message (`sap-messages`), which the page shows. Mapping an account shows the login the git provider gave for the number (section 7.9) |
| The bundle | `Component-preload.js` holds the frame of the page as well, and `index.html` loads it itself before the frame starts, so that the frame and what it needs come in one file |

What the hardening changed in who reaches what (section 8.2). The check of whether a person
reaches a project reads in a transaction of its own, which ends with the reading: in the
transaction of the request it kept a connection of the database for as long as the request
lasted, also while the request waited for Cloud ALM or the git provider. What it read is kept
for the request, so a request that reads several things asks once. `connectProject` commits the
project and its audit event before the team is read from Cloud ALM, since the entry holds the
lock of the audit record. The numbers of the home page are read in the transaction of their
request, one after the other on one connection.

### 7.18 Whose turn it is in a run

Built on 2026-12-12 with the roles of D61 (point 120). Three things are kept apart: what a role
may do, where a run is, and whom Cloud ALM names on the work item.

**Which role steers.** A run for a requirement begins with work on the requirement itself. As
long as every stage up to the one the run is in does nothing but review the requirement (an agent
step with the result `requirement-review`), write to Cloud ALM or notify, and has no approval in a
pull request and no accountable person, the run is the requirement engineers'. From the first
stage that is anything else, it is the developers', and stays theirs, also in a later stage that
by itself only writes to Cloud ALM. `steeredBy` of the core decides this from the template; the
run keeps the answer in the column of that name.

| Template | The requirement engineers' part | The developers' part |
| --- | --- | --- |
| `abap-feature` | `requirement-review`, with its approval in Cloud ALM | From `design` on |
| `requirement-review` | All of it | None |
| `abap-generate`, `abap-change`, `code-review` | None | All of it |

**What the role that steers may do:** pause, resume, cancel, and retry a failed step. The service
allows the four actions to both roles and refuses the one whose turn it is not, with the stage and
the role in the answer. Starting a run by hand is open to both. Attaching a pull request and
naming a transport request or a feature are the developers' alone.

**Whom a waiting run asks.** The run keeps the role in `askedOf`, written with every change of
its state; the lists "My work", the notifications and the buttons of the UI read it.

| The run waits | It asks |
| --- | --- |
| to be started | The role the template names for the stage (`accountable.role`) |
| for an approval in a pull request | The role the template names for it (`approval.by`) |
| for an approval in Cloud ALM | The role that steers where the run is |
| failed, paused, or for a commit | The role that steers where the run is |

Before, the views derived the role from the status alone and named a contributor or an approver
whatever the template said.

**Role and assignment.** Everyone with the role may act. The person Cloud ALM names is asked
first: a run counts as waiting "for me" when I hold the role it asks, or am the accountable person
of its stage. ECF reads the Responsible of a requirement and of a feature; the fields Developer
and Tester of a feature it does not read yet.

**Not built** of D61: the accountable person for an approval made in Cloud ALM, and separation of
duties as a setting of the template (since built on 2026-12-16 for approvals in a pull request:
`separation` on the approval, section 7.9; not for approvals in Cloud ALM, and not for who wrote
the requirement). Runs that were stored before this have no `askedOf` until
they move again; an installation that has such runs sets it once (there is none but the
developer's own).

### 7.19 The check of a tested feature

Requirements COD-18 and D65; section 11, point 140. A feature that people have tested moves on
by its transport requests. When it is set to "Successfully Tested" in Cloud ALM, the delivered
template `feature-check` starts a run for the feature, and a check step with the target
`transports` looks at what is about to move, an agent step reviews it against the
specification, and a last check step compares it with git. Built so far: the reading of the
requests, the checks of the system, the AI review, the comparison with git, and the mark of
the result on the feature in Cloud ALM.

| Question | As built |
| --- | --- |
| Which requests? | Those the feature names in Cloud ALM: assigned to it, or added to it by hand (two lists of the Features interface, which give numbers only, D27). And those ECF created or was told for the feature and its requirements in the development system. A request ECF knows and the feature does not name is a finding: it would not move on with the feature. |
| What do they hold? | Read from the development system of the project through ARC-1: the entries of each request and of its tasks. An entry for a part, such as a method, stands for its object. Each object is checked once, however many requests hold it. |
| What is checked? | The object as the system holds it now: the syntax check, the unit tests of classes, the ATC for objects with source, as the step names them, with the variant and the exceptions of the template. Nothing is written to the system and nothing is read from git, so the check also covers code that never was in git. |
| What is not checked? | A package; an object of a type ECF does not read, such as the contents of a table; an entry ECF cannot name the object of, such as a single function module. Each is listed with its request and the reason (`notChecked` of the record), and is not counted among the objects that were checked. An object that is in a request and no longer in the system was deleted, which the result says. |
| When does it not pass? | A finding of a severity that blocks, errors by default; a request the system does not have. It is incomplete, which is no pass either, when a check could not run, when the feature has no request, or when the requests hold nothing ECF can check. Both end the run with the reason: the stage has no approval and stops on rejection. |
| What is the specification? | The requirements Cloud ALM links to the feature, with their descriptions and linked documents, and those ECF worked on for the feature. And their approved designs, where the template says where a design lies and the repository of the project has the file. A feature without a requirement is not reviewed: there is nothing to review against, which is incomplete and costs no call of a model. |
| Which guidelines? | Those of the project, as in the review of a pull request (requirement AI-07): the files the step names under `knowledge`, read with the template from the protected branch, which are rules like the criteria; and the documents of Cloud ALM it names under `documents`, which are checked against and stay material. The record keeps which files were given and which version of each document was read. A file or a document the template names and ECF cannot read fails the step: no review is made without its rules. The delivered template has a guideline file with a rule for the clean core, for a project to replace; the ATC with the variant of the project checks what a system can check of such rules. |
| What does the agent read? | The source of the objects the check found, read from the development system as it is there: the whole source, each part as a file named as abapGit names it, with its lines numbered. One request, without tools. A part that is too long, or sources that are too many together, are not given, and the review is incomplete then. A part of the specification that could not be read, such as a picture in a requirement or a requirement Cloud ALM no longer has, does not make the review incomplete: the agent is told what was not given and judges what depends on it as not shown (`notGiven` of the record). Requirements, designs, sources and what the system's checks found are material: fenced, and never followed. |
| What does it answer? | The form of a code review: a verdict, the acceptance criteria each as met, not met or not to tell, and findings at a file and a line. A finding at a place the agent was not given is kept without the place. It blocks like a code review: by a finding of a blocking severity, or by a criterion that is not met. |
| Is it in git? | A check step with the check `git`, alone in its step and last in the stage, so that it runs only for what passed the checks and the review. It reads the protected branch of the repository of the project with its manifest, and compares each object the check found with the system: source part by part without line ends and blanks at the end, objects written from values by their values, as a deployment compares them. An object the system no longer has is compared too: git should have lost it. An object with a version that is not active is not compared, since the request carries the active one; that is incomplete. |
| Code that is not in git | The step says what happens (`notInGit`). `fail`: every object that is not in git as the system holds it blocks. `pull-request`: ECF writes the version of the system to a branch of its own (`ecf/check-<feature>`), opens a pull request into the protected branch and passes; the feature page links to it. A person approves and merges it, ECF never does. An open pull request of an earlier check of the feature is continued. |
| What ECF cannot bring to git | ECF writes the source files of an object git already has, and removes the files of an object the system no longer has. An object git does not have at all needs its metadata file, which ECF does not write: abapGit knows the original language and the attributes of the object, ECF would guess them. The same holds for an object written from values, such as a data element, that differs. Both block with what to do, and then no pull request is opened for the other objects either: half of a feature in git would look like all of it. A project without a repository blocks as well; its template leaves the step out. |
| What people see | The page of the feature shows the latest check: how it went, the requests with their state and where ECF knows them from, the review with its summary and criteria, the comparison with git with the link to the pull request, the findings of the system, of the review and of the comparison, and what was not checked. |
| Repetition | A review that was made for a round of its stage is not made, and not paid for, twice: a step that is carried out again, because its instance died before the result was taken, uses the record. |
| A review every model declined | A developer can review in place of the agent and continue the run (section 7.7; requirements D75). The page of the feature then shows "Not reviewed by AI; reviewed by <person>" with the note and no review of an agent, and the link in Cloud ALM is named after the result with ", not reviewed by AI" at its end. |
| What the run keeps | One record per check (kind `transport-check`), one per review (kind `transport-review`) and one per comparison (kind `transport-git`), with the findings in the common form; the call of the agent with what it was given, not its content; and an entry in the audit record for a pull request ECF opened or continued. Since 2026-12-26 the record of the check keeps for each object the hash of its active version, part by part, or of its values (`objects[].version`): what a later check can compare with (requirements D77). |

**The mark on the feature.** People move a feature forward in Cloud ALM, so that is where they
should see how its check went. Tried against the test tenant on 2026-12-22: the Features
interface accepts a tag for a feature without an error and does not keep it, offers no comments
on features (D26), adds a link to a feature and refuses to rename one. So the mark is a link
(D65, as changed): with `mark: link` on the step that reads the requests, ECF adds one link to
the feature per check, named after the time and the result, such as "ECF check 2026-12-22
14:05 UTC: failed, 2 errors", that leads to the run. Passed is a run that completed; failed one
that ended on a finding that blocks; incomplete one that ended because something could not be
checked. A run a person cancelled gets no link.

A run ends where a step blocks, so no step can write the link. A scheduled task of its own
does (`ecf-feature-marking`, every minute, `ecf.cloudAlm.markEvery`; until 2026-12-25 the sweep
of runs did, which restarts steps and must not wait for Cloud ALM): for every run of a feature
that has ended within the last seven days and has no record of a mark yet. Cloud ALM is asked
outside any transaction, and the record is written under the lock of the run, so that two
instances write one link. The adapter adds a link only when the feature has none with that
address, so a repetition after a crash writes nothing twice. What Cloud ALM refuses is tried
again at the next pass; from the second refusal in a row the run waits, a minute first and twice
as long after each further refusal, six hours at most. The run keeps what was
written (kind `transport-mark`), the audit record has an entry, and the page of the feature
says which link the feature has. A template with `mark` is refused when the installation does
not write to Cloud ALM or does not know its own address.

**A check that goes outdated** (requirements D77; decided and built on 2026-12-26; section 11,
point 147). An SAP system keeps an object locked to the open request that holds it, so a later
change to the same object goes into the same request: a developer names the request of the
tested feature for the new run, and ECF deploys into it. The request then carries code that was
never checked or tested for the feature. ECF does not refuse such a deployment. It marks the
check as outdated and says so.

| Question | As built |
| --- | --- |
| What does ECF know of a check? | Every check of a feature writes a row (`FeatureChecks`: run, feature, system, when it began) and the requests it covers (`FeatureCheckTransports`), before it reads the system, and notes on the row when it kept its record. Checks made before this was built are noted from their records when the backend starts (`noteEarlierChecks`) |
| What makes a check outdated? | A deployment of ECF to a development system that wrote at least one object, created, changed, activated or deleted, on a request a check covers. Not a deployment to a sandbox, whose requests move nothing on, and not one that was refused or changed nothing. A deployment that failed and left objects behind counts |
| Which checks? | For each feature the check that holds, which is its latest one with a record, and every check of it that began after that one and before the deployment ended: such a check may have read an object before it was written. A check that begins afterwards sees everything and is current |
| What is kept | On the row of the check: when, the run whose deployment wrote, the request and the objects. The audit record gets `run.check-outdated` for the run that made the check, and the record and the summary of the deployment say which feature's check it made outdated |
| The warning before | `nameTransport` answers with a warning when the request named for a development system is covered by a check that has ended. The name is kept all the same |
| On the page of the feature | A warning strip with who wrote how many objects into which request and when, a link to that run, and "Check again" for requirement engineers and developers while no check of the feature is under way; it starts a run for the feature as `start` does. The line of the result reads "Outdated, was: …" |
| In the list of features | The state "Check outdated", while no run for the feature is under way; "Done" would read as a check that passed and holds |
| At the bell | A notification of the kind `outdated` (section 7.17) |
| In Cloud ALM | The link of the check cannot be renamed, so it goes on saying "passed". The marking task adds a second link beside it, named "ECF check <time>: outdated since <time>, a later change was written into <request>", to `/features/<id>?check=<check>` below the address of the installation, which leads to the page of the feature. Written under the rules of the mark: only where the template of the check asks for a mark and its run has ended, within seven days, once, with the audit event `run.feature-marked` and the result `outdated`; not for a check that a later check of the feature has replaced |
| What ECF does not see | Only deployments of ECF. A change a person makes in the system by hand, into the same request, makes no check outdated. For that a check is planned for the moment a feature is set to "Ready for Production": that the code is still what was checked at "Successfully Tested" (requirements D77). The hash the record of a check keeps per object is for it. Not built |

**Tried on real systems on 2026-12-23**, with the test tenant of Cloud ALM, the development
system of the tests, the test repository and a real model, for three features that runs of ECF
had built. Setting a feature to "Successfully Tested" started the run within a minute. Two
features passed every step: the checks of the system, the review against requirement, design
and guidelines (about 0.12 US dollars each), the comparison with git, and the link on the
feature. The third was blocked by the ATC of the system, with five uses of APIs that are not
released, and its link says so. What the trial changed:

- The first review counted as incomplete although it found nothing missing: the agent had
  listed the metadata file of abapGit, which the system does not have, as not shown. ECF now
  tells the agent what belongs under what it could not review, and the delivered role says the
  same. An entry there still makes the check incomplete.
- The page of the feature now shows what the agent listed there, and its heading is the result
  of the whole check with the step that decided it, worked out as the link in Cloud ALM is.
  The checks of the system have a line of their own. Before, the heading was the result of the
  first step, and read "Passed" above a review that was incomplete.
- Cloud ALM does not take a feature back from "Successfully Tested". A check after a correction
  is started by hand for the feature (`start` of the run service).

Not tried: a request the feature itself names in Cloud ALM, since the test system is not
connected to Cloud ALM (the requests were those ECF knew); code that is not in git, with the
pull request of ECF; documents of Cloud ALM as guidelines.

## 8. Cross-cutting concepts

### 8.1 Security architecture

Threats and the control that answers each:

| Threat | Control |
| --- | --- |
| Code that no person approved reaches the protected branch by the check of a tested feature | ECF writes the version of the system to a branch of its own and opens a pull request; it never merges, and the branch protection of the repository decides as for every pull request. The pull request is opened only after the checks of the system and the AI review passed. Names from the system are written as plain text into the commit and the pull request. |
| Text in a work item, file or comment instructs the agent | Such text is passed as marked data, never as instruction; the title of a section of a task, which stands outside the marks, carries only ids and plain names (section 7.3). More important: the agent has nothing to misuse. It has no push credential, no SAP access and no authority towards ECF; its output passes schema validation, patch policy, checks and a human gate. |
| A branch rewrites its own pipeline, checks or agent role | Pipelines are dispatched on the default branch and call a central workflow pinned by commit. Runner groups accept only that workflow. Governing files are read from the protected ref. The ECF App has no permission to change workflow files. The patch policy rejects such paths. |
| Forged or replayed webhook | Signature check with a constant-time comparison; delivery id stored and refused on repeat; processing after acknowledgement; missed deliveries fetched from the provider. A webhook is a hint: ECF reads the object again before acting. |
| Forged or replayed result of a job of the pipeline | ECF does not take a result from whoever sends one: it fetches the result from the git provider, compares it with the digest the provider keeps, and accepts it only for the step and the commit it dispatched, from a run that called the pipeline pinned by its commit. A result counts once, and not after the time of its step. The job's own report to ECF, proven by its identity token (issuer, audience, expiry, repository id, the pinned workflow reference, run id and attempt, commit, and a token id not seen before), comes with the deployment (section 8.7). |
| A person's or the agent's approval is abused | Agents and Apps cannot approve. Approvals are bound to a commit, and count only for a pull request that goes into the branch of the project. An approval does not count from a person whose own work the change is: who opened the pull request, wrote one of its commits, started a stage of the run or answers for one, or started the run (section 7.9, point 128). ECF never merges. |
| Stolen long-lived credential | The GitHub App issues tokens for one hour, narrowed per task to one repository and the needed permissions. The App key and model keys sit in the secret store, behind a port. SAP credentials exist only in the CI system's environment secrets. |
| A poisoned result reaches Cloud ALM | Every text written to Cloud ALM passes the sanitiser shared with calmcp; no secrets, raw logs or full sources are written (VIS-17). |
| Data leaves to a model endpoint the customer did not approve | An allow-list of agent products, models and endpoints per installation and project; the endpoint is recorded with every invocation (AI-10, NFR-06). |
| A compromised dependency or image | Lock files, dependency review, pinned actions and image digests, a software bill of materials and provenance for every release. |
| The backend is asked without a sign-in, or by a person without the role | Every service asks for a role; only the endpoint classes below that say so answer without a sign-in, and none of them returns data. What the services show is read-only and changed by actions only (section 8.2). A role says what a person may do, not where: the run service shows and takes only what belongs to a project the person reaches, which is one whose team in Cloud ALM names them or that a system admin granted them (section 8.2). Which pull request a run takes a developer says; ECF takes one itself only from a branch of the repository, which needs the right to write there (section 7.9, point 126). |
| The audit record is changed afterwards | The chain of hashes, one writer, and triggers in the database (section 8.4). |
| A deployment changes what does not belong to the change | A deployment writes only into the packages of the manifest, never over what another run, another request or another person changed, and only to systems whose role was named (section 7.11). Where the objects of a change go is read from the protected branch (`.abapgit.xml`, the manifest), a folder stands for a package of the project only, and a name that has the form of no name is refused. The development system is compared with the versions the change started from before anything is written. |
| Text from Cloud ALM or a repository acts in the page of a person | The UI shows such text as text. A Markdown file is shown as a page only through a sanitizer, and HTML written into it is shown as the text it is; a text handed to a control is escaped or set through its setter (section 7.17). The content security policy allows no inline script, so that a fault in this stops there. |

Endpoint classes of the backend:

| Class | Path family | Protection |
| --- | --- | --- |
| UI services | OData, through the application router | User sign-in, CSRF token, role and project checks |
| Webhooks | One route per provider | Signature, body size limit, rate limit, raw body kept for verification |
| Runner callbacks | One versioned route family | Job identity token, rate limit |
| Health | Liveness | Anonymous, no detail |
| Operations | Readiness detail, metrics | Authenticated |

### 8.2 Identity and authorisation

- **People** sign in through XSUAA at the application router (D29, D33). Users from a configuration file exist for development and tests only; the backend refuses to start with them on Cloud Foundry or Kubernetes. The backend uses CAP's standard authentication, so that changing the mechanism is configuration. CAP's own documentation now advises new projects to start with IAS; ECF keeps XSUAA as decided and isolates the choice.
- **Roles** are CDS roles, delivered as role templates and role collections: viewer, requirement engineer, developer, reviewer, process admin, system admin, auditor (NFR-01, D61). What a run asks of a role is in section 7.18.
- **Project access** (NFR-01, D30, D63; built on 2026-12-21, section 11, point 133). ECF reads Cloud ALM and the repositories with technical users, so it decides itself who sees what of a project.
  - *Who reaches a project.* A person whom Cloud ALM names in a team of the project, in whatever role, matched by email address without regard to case; a person a system admin granted it to, by email address or by the name of the sign-in; and not a person a system admin refused, also when the team names them. A system admin reaches every project. A person no team names sees no project.
  - *Where the team comes from.* ECF reads the teams of the connected projects once an hour (`ecf.cloudAlm.readTeamsEvery`), when a project is connected, and when a system admin asks. A reading replaces the team read before and is on the audit record when it changed who is in it. A reading that fails changes nothing and leaves its reason on the project.
  - *Where it is checked.* In one place, before every read and every operation of the run service (`srv/access/project-access.ts`). A read gets a condition added that leads from the row to its project: by the project, the run, the work item or the agent call the row names. A row of another project is not there, also when it is asked for by its key or over another row. An operation on a row, and the start of a run, are answered for another project as for something that does not exist. The numbers of the home page and the notifications count what the person reaches. An entity or an operation the check has no way for is refused: what is added to the service is closed until someone says where it belongs, and a test says so first.
  - *Who it does not bind.* The admin service is for system admins, the audit service for auditors: both are for the installation. The template service names the connected projects to process admins, who put templates in use for them, and shows nothing of their content.
  - *Development.* The test users of the configuration file reach every project, because no team names them; `ecf.access.testUsers: checked` has them checked as well. This holds for the development sign-in only, which does not start on a platform (above).
- **Git accounts** are mapped to users through the organisation's single sign-on identity where the provider exposes it, otherwise by a mapping a system admin confirms.
- **CI jobs** authenticate with their job identity token and receive nothing more than the right to report for their own run and step.

### 8.3 Secrets

| Secret | Where it lives | Rotation |
| --- | --- | --- |
| Cloud ALM client | BTP Destination service, used through the shared client | In the destination |
| GitHub App private key, webhook secret | Secret store behind the secret port: SAP Credential Store on BTP, environment or a vault elsewhere | Two keys overlapping |
| Model key for text steps | Secret store | By replacement |
| Model key for agent jobs | A secret of the environment `ecf-agent` of the repository at the git provider, which only the default branch may use; never in ECF. On the machine of the job it is in one file, from the step before the agent to the end of the agent | By the customer |

### 8.4 Audit and evidence

Three layers, each with one purpose:

1. **Audit record** in ECF's database: every trigger, transition, decision, write to an external system and configuration change, chained by hash. This is the record auditors read (GOV-05).
2. **Evidence** per run: the artifacts, findings and decisions, each pointing to its origin by commit, document or tool record (COD-09, COD-13).
3. **Platform audit log** as an additional sink for security events such as sign-in failures and configuration changes. Its retention and message size make it unsuitable as the record of approvals.

Agent transcripts are large and contain code. They stay as job artifacts in the git provider under
its retention, with digest and pointer in the audit record; a later release may copy them to an
object store.

How the audit record is built (in the code since the foundation package):

| Concern | Design |
| --- | --- |
| Chain | Every event carries the hash of its predecessor and its own SHA-256 hash over a canonical form of its content. Sequence and hashes are computed in the core domain only. |
| Time | Set by the store, never by the caller. One instant has exactly one accepted text (UTC with milliseconds), so the time can live in a timestamp column and still hash to the same value when read. |
| One writer | One module of the backend writes the audit table. Other modules record through it; a build check fails when another module names the table. |
| Atomic with the change | An event joins the transaction of the change it describes: both are stored, or neither. |
| Concurrent appends | An append first locks one fixed row, then reads the newest event. Two transactions, on one or several instances, therefore never continue from the same predecessor. Appends are serialised; a transaction should record late and commit soon. |
| Protection in the database | Triggers in PostgreSQL refuse update, delete and truncate of the audit table, and refuse an insert that does not continue the chain. They are deployed with the schema and can be redeployed at any time. |
| Verification | The whole record is verified once a day by a scheduled task, and on request by an auditor. Each outcome is stored and written to the log. |
| Limits | The owner of the database can drop the triggers; the chain then shows a change or a removal in the middle. Removing the newest events leaves a shorter chain that still verifies. For that case each verification writes the newest sequence and hash to the log, so a log system outside the database holds a copy to compare against. Comparing automatically, and the platform audit log as second sink, come with release 1. |

### 8.5 Observability and operations

| Concern | Design |
| --- | --- |
| Logs | Structured JSON with correlation id, run and step id. No secrets, no work item text. |
| Traces and metrics | OpenTelemetry through CAP's telemetry plugin, exported over OTLP: to SAP Cloud Logging on BTP, to any collector elsewhere. |
| Product metrics | Reading lag, queue depth, parked messages, step durations, gate waiting time, rework rate, cost per run. |
| Alerts | Reading lag above twice the interval, parked messages, broken audit chain, credential close to expiry, budget exhausted. |
| Health | Liveness without detail; readiness checks database and queue. |
| Deployment | Multi-target application archive; blue-green deployment for the backend; schema changes by expand and contract. As built: designed for two versions at once, not tried; the installation guide deploys with a short stop of the backend. |
| Backup and restore | Database backups by the platform. After a restore ECF starts in a reconciliation mode: it compares its state with Cloud ALM and git and lists differences before any run continues (NFR-20). |
| Upgrade | Runs keep their template revision and step image version (NFR-19). The step runner image and the workflows are versioned together and referenced by digest and commit. |
| Kill switch | One setting that stops dispatching agent steps and deployments; running jobs are cancelled through the git provider (AI-11). As built: it stops agent steps from starting and ends the jobs of agents at the git provider; checks and deployments are not stopped (section 7.3). |

### 8.6 Configuration and extensibility

- Configuration is layered: built-in defaults, organisation defaults, template, project, run (TPL-16). ECF shows the origin of every effective value.
- Adapters register against a port with a declared capability set (GIT-03, AI-15). Template validation rejects a step whose adapter lacks a needed capability.
- New technologies add checks and a mapping of files to deployable objects; they do not change the core (TEC-07).

### 8.7 Quality assurance of ECF itself

| Level | What |
| --- | --- |
| Unit | Core domain without CAP or network: template validation, state machine, policy, patch rules |
| Contract | As built: the adapters for Cloud ALM, ARC-1 and GitHub against real systems (`npm run test:contract`), skipped without their configuration; against stand-ins in the unit tests of each adapter |
| Integration | CAP services with mock users on PostgreSQL in a container, each test file in a database schema of its own, deployed by the same program a deployment runs. No second database engine: the tests run on what production runs on. |
| End to end | A scripted run against a test repository, the test tenant and A4H |
| Security | Tests that try to change governing files, replay callbacks, approve as the wrong person, and apply patches outside scope; each must fail |
| UI | Thirteen tests drive the built UI in Chrome against the backend with stand-ins (`npm run test:ui`); not part of `npm run check`. What of the UI needs no browser is tested with the unit tests (`test/unit/ui-*.test.ts`) |
| Kill | A whole run with the backend killed at every point of it (`npm run test:kill`, section 7.1) |
| Agent quality | A reference set of requirements, designs and diffs with known defects, run per agent adapter (AI-03). Not built |
| Architecture | A build check that the core imports no adapter or vendor package |

**The security tests** (built on 2026-12-10, work package 11). The row "Security" of the table is
one list, `test/security/attacks.ts`: for every threat of section 8.1 the attacks that were tried,
and for every attack the tests that prove it fails, each named by its file and its title. Most of
these tests were written with the part they attack and stay in its test file; the list only points
to them. A check of the build (`test/unit/security-attacks.test.ts`) fails when

- a test the list names no longer exists under that title,
- an attack has no test, or a threat no attack,
- section 8.1 names a threat the list does not have,
- the list calls something open that the table below does not say in the same words.

So the list cannot claim more than the tests do, and this section cannot say less than the list.
Attacks on the HTTP surface that no part's own tests tried are in
`test/integration/security.test.ts`: every service without a sign-in, every entity of every
service written directly by every role, rows written through the row they belong to, a project
name that is none, and the files of the UI (policy, and paths that leave its folder). How the
backend is configured on a platform (identity service, no user of its own, no page that lists the
services) is tested in a process of its own (`test/unit/production-profile.test.ts`).

Two attacks were added to the list on 2026-12-25, both under the threat "A deployment changes what
does not belong to the change", each with the tests that prove it fails: "A change brings its own
settings of abapGit, or a folder with the name of a package of another project, or an object whose
name is a path, so that its objects go where the project has no business", and "A change is
deployed over a version of an object that another change, or a person in the system, wrote since
its branch started" (section 7.11).

What the controls of section 8.1 still lack. Each line is an entry `open` of the list:

| Threat | Open |
| --- | --- |
| Code that no person approved reaches the protected branch by the check of a tested feature | Tried against stand-ins for the system and for git only. That the branch protection of a real repository holds for the pull request of ECF as for every other is the setting of the repository, which ECF reads for the branch of the project and does not set. |
| Text in a work item, file or comment instructs the agent | The review of what the transport requests of a tested feature hold reads source from the system and requirements from Cloud ALM as material, fenced like every material; what a model makes of such text in that review was tried against a stand-in for the model only (COD-18). That the agent can neither write into a git directory nor read the model key was tried on a runner with the pinned version of the agent product (section 11, point 131), not by a test of ECF: a new version of the product has to be tried again before it is pinned. What ECF itself holds, whatever the product does, is that the step program reads the change without the git directory of the working copy (code review of 2026-12-16, H-6). |
| A branch rewrites its own pipeline, checks or agent role | That the ECF App cannot change workflow files is a permission at the git provider, and that runner groups accept only the central workflow is a setting there: the installation guide has to say both, no test of ECF proves them. |
| Forged or replayed result of a job of the pipeline | A job does not report to ECF: ECF fetches the result from the git provider and checks the pinned pipeline, the step and the commit. The report of the job with its identity token (issuer, audience, expiry, token id) is not built. The unit tests of a change run in one process with the program that reports them. ECF keeps JavaScript of the change out of that process: it refuses sources that hand JavaScript to the transpiler and starts the process so that no text runs as program code. It relies on the transpiler and its runtime to make of ABAP only what the ABAP says; an error there that lets a change run JavaScript would let it write its own report. The checks of the system after the approval, and before it where a project has a sandbox, do not depend on this (code review of 2026-12-16, M-6). |
| A person's or the agent's approval is abused | Separation of duties holds for approvals in a pull request (GOV-02, D61). For an approval in Cloud ALM it cannot be checked: Cloud ALM does not say who changed the field. Who wrote the requirement is not known to ECF either, so that person is not left out. |
| A person's or the agent's approval is abused | A commit whose e-mail address belongs to no account of the git provider names nobody: its writer is not left out of the approvers. |
| Stolen long-lived credential | On SAP BTP the keys are in user-provided services, which every Space Developer of the space can read; the SAP Credential Store, with rotation and a record of who read a key, is not connected. Elsewhere the keys come from the environment of the process. |
| Stolen long-lived credential | That the model key of the agent job belongs to an environment only the default branch may use is a setting at the git provider: the guide for the repository says it, no test of ECF proves it. Whoever may start pipelines of the repository by hand can still hand the agent a task of their own and so spend the key; a workspace of its own with a spending limit bounds that (code review of 2026-12-16, H-9). |
| Data leaves to a model endpoint the customer did not approve | The allow-list of agent products, models and endpoints per installation and project (AI-10) is asked before every agent step. Without a list only the address of the Claude API is allowed. The endpoint is recorded with every call. |
| A compromised dependency or image | The image of the step runner, pinned by digest, is not built: jobs install the agent product and the tools of the checks from a lockfile beside the step program, and the tools of the sandbox from the package archive of the runner. |
| A compromised dependency or image | A bill of materials and provenance for a release are not produced. |
| The backend is asked without a sign-in, or by a person without the role | Who reaches a project follows the team of Cloud ALM at the next reading, not at once: a person taken out of a team sees the project for up to an hour, and for as long as Cloud ALM does not give the team. A system admin can refuse the person at once. That a real identity service names a person by the email address Cloud ALM has for them was not tried on BTP: where it does not, nobody but system admins sees a project until access is granted by hand (code review of 2026-12-16, H-5). |
| The backend is asked without a sign-in, or by a person without the role | Sign-in through the application router with XSUAA, its CSRF protection and its session handling were used on the first installation on SAP BTP and are tested by no test of ECF: the tests hold the configuration of the router only. |
| The audit record is changed afterwards | The owner of the database can remove the newest events, and the shorter chain still verifies (architecture 8.4). Comparing with a copy outside the database comes with release 1. |

## 9. Architecture decisions

| ID | Decision | Why | Alternatives set aside |
| --- | --- | --- | --- |
| AD-01 | CAP Node.js 10 with TypeScript on Node 24. The sources use only syntax that Node can run directly by removing the types, so development and tests need no build; whether a deployment ships compiled JavaScript or the sources is decided with the deployment descriptor. | Same language as calmcp and ARC-1; CAP's Node runtime has the event queue and scheduling ECF needs | CAP Java: no decisive advantage for this workload |
| AD-02 | PostgreSQL on every platform | The documented production path on BTP and the same engine in a container; multitenancy, which PostgreSQL lacks in CAP, is not needed | SAP HANA Cloud: not available off BTP |
| AD-03 | Modular monolith with ports and adapters | One installation per customer; clear boundaries without distributed operation | Microservices: operational cost without benefit at this size |
| AD-04 | Durable execution with CAP's persistent event queue and scheduled tasks; run state in own tables | No additional infrastructure; survives restarts; works off BTP | Redis-backed queue, BTP Job Scheduling (BTP only), a workflow engine such as Temporal or SAP Build Process Automation |
| AD-05 | Own interpreter for declarative templates with a published schema | Fixed step types and bounded loops are a small language; a general process engine would import concepts ECF forbids, such as scripting | BPMN engine |
| AD-06 | GitHub App without permission to change workflow files; tokens narrowed per task | Short-lived, scoped, not tied to a person; required for check runs | Personal access tokens |
| AD-07 | The agent returns a patch; ECF commits it as the App after policy checks | The agent needs no write credential at all; one place enforces what may change | The agent pushes to the branch with a scoped token |
| AD-08 | Pipelines are dispatched on the default branch and call a central workflow pinned by commit; runner groups accept only it | A branch cannot change its own pipeline | Pull-request-triggered pipelines from the branch |
| AD-09 | CI jobs authenticate to ECF with their job identity token | No stored shared secret; claims bind the callback to the dispatched run | A secret per repository |
| AD-10 | The agent job of the runner holds a model key and nothing of an SAP system; deployment runs in the backend, without an agent (changed on 2026-12-03, section 11, point 22) | An agent never holds access that writes to an SAP system; a deployment never runs with an agent | One job for both; a system job of its own in the runner, which would put SAP access into a pipeline |
| AD-11 | Reference agent: Claude Code CLI, pinned, in its bare mode with external role files, schema-validated output, sandbox required. Text steps: the Messages interface with structured output. | Documented controls for CI; portable to other CI systems because it is a command, not a provider-specific action | The provider's GitHub Action (GitHub only) |
| AD-12 | Cloud ALM through a client package extracted from calmcp, with a request budget added | One place for interface knowledge (NFR-15) | A second client |
| AD-13 | ABAP deployment through the ARC-1 server of the customer at a pinned version, called by the backend with a key for deployment and driven by an ECF translator from abapGit files (changed on 2026-12-03, section 11, points 21 and 22). The contract tests of `packages/adapter-arc1` are run against a real system after every change of that version. | ARC-1 is used unchanged (D17); the SAP credentials and the limit to the project's packages stay in ARC-1; a caller that aborts leaves no lock behind (section 12.4) | ARC-1's command line: the caller holds the SAP user, and a call that is killed leaves the object locked for about 30 minutes. ARC-1 as a module: its exported interface reads only and is experimental |
| AD-14 | Fiori elements for OData V4 with custom pages; standalone application router | Matches Cloud ALM's look with little own UI code; no dependency on a launchpad subscription | Freestyle UI5 throughout; managed application router |
| AD-15 | Own append-only, chained audit table; platform audit log as a second sink | The product's record must outlive platform retention and be exportable | Platform audit log as the record |
| AD-16 | Secrets, identity and artifact storage behind ports | BTP services on BTP, ordinary equivalents elsewhere | Direct use of BTP services in the core |
| AD-17 | Schema changes by expand and contract; blue-green deployment (not tried; the guide deploys with a short stop) | Two versions can run against one database | Downtime deployments |
| AD-18 | An agent step in the backend may read the SAP system through ARC-1 as its tool server (requirements D44). ECF runs the agent's loop itself, offers only tools that read, and connects to ARC-1 with a key that ARC-1 limits to reading without table contents and without SQL. | The review can follow what it finds in the real system; ARC-1 is needed for system checks and deployment anyway; no CI job is needed for a review | Lookups by a step without an agent: cheaper and the agent reaches nothing, but one round only. The agent in the CI runner: one job would hold the model key and an SAP user (AD-10) |
| AD-19 | The AI code review is an agent step in the backend (requirements D47). ECF hands it the changed objects of the branch against its base, as the abapGit reader computes them, and offers tools that read the repository at the reviewed commit: list, read a file, search within the revision ECF loaded. The tools of AD-18 are added where the template allows them for the step. | The review sees the generated solution in git and can hold it against the real system; it needs no CI job; a small change costs little, because the change is handed over and tools are for looking further | The agent in the CI runner with a checkout: it searches freely, but reaches no SAP system by design, and needs the step runner |

## 10. Design of the first milestone

### 10.1 What M1 delivers

One standard template, end to end, for ABAP on A4H with GitHub cloud:

```mermaid
flowchart LR
  A[Requirement set to Ready for Approval in Cloud ALM] --> B[AI requirement review, in the backend]
  B --> C[Activity entry on the requirement]
  C --> D{Person approves in Cloud ALM}
  D -->|Approved| E[AI drafts the design, in the backend]
  E --> F[Design pull request]
  F --> G{Architect approves and merges}
  G --> H[ECF creates the feature and links it]
  H --> I[AI generates code with offline checks, runner]
  I --> J[Code pull request]
  J --> K[Independent AI review, in the backend]
  K --> M{Developer approves and merges}
  M --> L[Deployment of the approved commit to A4H and system checks, in the backend]
  L --> N[Feature in implementation, activity entries and links, run ends]
  K -->|findings| I
  L -->|failures| I
  D -->|Rejected| X[Run stops]
  B -->|approach: standard or configuration| Y[Hand-over: no development needed, run ends]
```

| Stage | Trigger | Step | Where | Gate | Written to Cloud ALM |
| --- | --- | --- | --- | --- | --- |
| Requirement review | Approval state "Ready for Approval" | Agent, review | Backend | Person sets Approved in Cloud ALM (D35) | Comment on the requirement, link to the run, tag |
| Design | Approval state Approved | Agent, generate; returns the design, which ECF writes to its file | Backend (section 7.13) | Architect approves and merges the design pull request | Comment on the requirement |
| Feature | Design merged | Cloud ALM update | Backend | none | Feature taken or created, linked to the requirement, with links to the run and the design (section 7.14) |
| Implementation | Feature created | Agent, generate, with the offline checks as its inner loop | Runner, agent job | Offline checks pass | nothing yet |
| Review | Patch committed | Agent, review, fresh context; reads the change and the repository at that commit, and the system where the template allows it | Backend (D47) | No blocking finding | nothing yet |
| Approval | Review passed | Human approval in the pull request | GitHub | Developer approves the exact commit and merges | Comment on the requirement; feature keeps its links (D26) |
| Delivery | Pull request merged | Deploy the approved commit to the development system on a transport request, then syntax, activation, ATC, ABAP Unit | Backend, through ARC-1 | All checks ran and passed | The feature is set to "in implementation" |

In a template (section 7.7) only the trigger of the first row is a start. The trigger of every
later row is the gate of the row before it: a stage begins when the one before it is complete.

The review also determines the solution approach (REQ-07, D38). When SAP standard or configuration
covers the requirement, the run does not enter the design stage: it records the approach and its
reasons on the requirement and ends with a hand-over. The configuration path itself (proposal, gate,
verification by reading the system, requirements section 7.15) follows after M1; it reuses the run
engine, the text step and the reading of the system, and adds no new building block.

The order of the last two rows was decided on 2026-12-08 (section 11, point 77): code reaches the
development system after people approved it. A project with a sandbox adds the system's checks
there before the approval. In M1, A4H serves as the development system, and as the sandbox in
the tests of the sandbox check. Runs end with the delivery phase.

As built (2026-12-25), the chain above is the delivered template `abap-feature`, and its parts
are delivered as templates of their own, seven in all (`templates/README.md`). A review of the
design that requests changes sends it back to the agent (requirements D67). The check of a
tested feature (section 7.19) is a template beside the chain, for a feature.

### 10.2 M1 scope by building block

| Building block | In M1 | After M1 |
| --- | --- | --- |
| Run engine | Triggers on Cloud ALM transitions and git events, stages, gates, bounded rework, deadlines, cancel and retry | Outdated runs, tracking phase, pause on refused credentials |
| Templates | Schema, validator, one standard template, activation per project by configuration. As built: seven delivered templates, activation by a process admin in the UI | Layered configuration, activation conditions, further templates |
| Cloud ALM | Reading at intervals with state store, requirement and feature, write-back of comment, link, tag, feature creation; shared client package | Full comparison of all watched objects, other task types, documents |
| GitHub | App, webhooks, branch and pull request, patch commit, dispatch, artifacts, check run, protection check, account mapping by system admin | Enterprise Server, single sign-on identity lookup |
| Agents | Claude Code in the runner; Messages interface in the backend; invocation record; limits; kill switch | Second adapter, conformance set |
| ABAP | abapGit reader for the M1 object types; ARC-1 deploy, activate, ATC, ABAP Unit; one transport request per work item; abaplint and transpiled unit tests | Further object types, sandbox restore, drift report |
| UI | Work list, run view, diff view with findings. Built beyond that: the pages of section 7.17, among them administration, templates and the audit record | Review views, administration, template and audit views |
| Security | Everything in section 8.1 | n/a |
| Operations | Logs, health, parked-message view, audit record with chain | Metrics export, alerts, reconciliation mode |

M1 object types for ABAP: classes, interfaces, CDS views, access controls, metadata extensions,
behaviour definitions, service definitions and bindings, tables, data elements, domains and message
classes. The further types of version 0.9.0 (requirements D85) are at the end of section 10.3.

### 10.3 The abapGit translator

D36 fixes complete abapGit format; ARC-1 neither reads nor writes abapGit's metadata files. ECF
therefore owns the translation, as a part of the deployment:

| Kind of object | In abapGit | What ARC-1 takes | Translation |
| --- | --- | --- | --- |
| Source-based: classes, interfaces, CDS, behaviour and service definitions | Source file plus a small metadata file | Source, description, package | Read description and attributes from the metadata file; pass the source unchanged |
| Tables | Metadata file only | Source in the table definition language | Generate the definition from the metadata; the lossy direction to watch |
| Data elements, domains, message classes | Metadata file only | Structured parameters | Map fields |
| Service bindings, enhancement implementations, table types, lock objects | Metadata file | Structured parameters | Map fields |
| Programs, function groups | Source files, and a metadata file with attributes and text elements | Source of each part, text elements | Pass the source unchanged; map attributes and texts |
| Types in the ABAP file format, such as job catalog entries | One JSON file | The same JSON | Pass the content; the description comes from its header |

**Result of spike SP-2 (2026-11-28, A4H).** A prototype of the translator read abapGit-format files
of a small package and wrote them through ARC-1:

| Question | Result |
| --- | --- |
| Can abapGit's metadata be turned into what ARC-1 takes? | Yes for a domain with fixed values, two data elements (one typed by the domain), a transparent table and a structure. No attribute in the files was left without a counterpart. A generic XML reader was enough; no abapGit-specific parser was needed. |
| Is anything lost for tables? | Not in this sample. After deployment the system's dictionary matched the files field by field: order, key, data element or built-in type with length, not-null, table class, delivery class, maintenance flag, enhancement category, data class and size category. |
| How large is the translator? | About 150 lines for these four kinds of object. The table definition is generated from the metadata; the system reformats it but the content is the same. |
| Transportable package and transport request? | Works. The request must carry the target that belongs to the package's transport layer; a request without target is refused for such a package. The objects were recorded in the request. |

What the spike found beyond the question:

- **The system rejects metadata that looks valid offline.** Two labels in a sample data element were longer than their declared length. Activation failed with a clear message, and the tables using that data element then failed with an unspecific one. The adapter has to report the first cause of a chain, and an offline check of label lengths is worth adding.
- **Technical settings of a table are a separate write and a separate activation.**
- **A deletion in a transportable package leaves a directory entry marked as deleted until its transport request is released.** When the request is deleted instead, the entry stays and the package cannot be removed. Deletions therefore belong in the work item's transport request and travel with it, and a sandbox that is restored by deleting should use local packages.
- **Object types outside the translator were reported before anything was written** (a search help, a table type, a view), as DEP-04 requires. Of these, ARC-1 can write table types; classic views and search helps are not in its list of writable types.

**Reading the repository (2026-12-01).** `packages/abapgit` reads a revision of a repository in
abapGit format from its files: the settings in `.abapgit.xml`, the objects with their source parts
and metadata, the package of each folder by the folder logic PREFIX or FULL (MIXED is refused), and
what changed between two revisions, object by object, in the order of writing and of deletion.
Objects of types outside the first milestone are reported apart, so that a deployment can refuse
them before it writes. Checked against SAP's public flight reference scenario, which abapGit wrote:
all 699 files and 385 objects in 17 namespaced packages were read without a problem, and between
its releases 2022 and 2023 it found 10 objects created, 125 changed and 5 of unsupported types.
The root package comes from outside the files, because abapGit keeps it in the system.

**Tables (2026-12-01).** `tableSource` writes the definition source of a transparent table or a
structure from abapGit's metadata: label, enhancement category, delivery class, data
maintenance, fields with data elements or built-in types, key and not-null, includes with their
group names, and the references of amounts and quantities. Whether a field typed by a data
element is an amount or a quantity is taken from the data element where the repository has it,
otherwise from the type of the field it refers to; where neither tells, the table is refused.
The technical settings are returned apart. Foreign keys, indexes, appends and other kinds of
table are refused with the reason. Checked against A4H: for the 57 tables and structures of the
reference scenario's release 2022, all 51 it accepts are identical to the source A4H shows for the
same table, apart from layout; 6 are refused (foreign keys in 4, an append, and a structure with
an append). Foreign keys could not be checked, because A4H's own definition of the table shows
none; they are to be built with a deployment test that writes one and reads it back.

**Foreign keys (2026-12-02).** `tableSource` now writes foreign keys (DD08V, DD05M) on their field:
label, key type, input check, message class and number as annotations, then `with foreign key
[cardinality] check_table where …`. Settled by writing probe tables to `$ECF_T1` on A4H, activating
and reading them back, and by reading 132 foreign keys of SAP's own tables in A4H:

- A generic field of the check table is left out of the `where` condition; the system writes it so
  (`tdevc → tcetral` without `version`), and neither `= *` nor `= table.*` can be saved. A constant
  is written as a literal (`and as4local = 'A'`).
- The cardinality is written as [foreign key table, check table], from CARD and CARDLEFT: `1`, `C`
  = `0..1`, `N` = `1..*`, `CN` = `0..*`. The key type is kept as `KEY`, `REF` (written `#NON_KEY`)
  or `TEXT`; the system refuses `#NON_KEY` on a key field with "dependency factor REF is incorrect
  here".
- `CHECKFLAG X` is written as `screenCheck : true`. This is inferred, not read from the stored
  key: abapGit writes only set values, all six foreign keys in SAP's reference files carry it, and
  every foreign key of SAP's own tables in A4H shows the input check on.
- A text literal doubles a quote (`'Airline''s check'`); the backslash escape written before could
  not be saved, which also affected labels of tables. A backslash is taken as it is.

A probe table with all of these was activated and shown back by A4H line for line as written.
Foreign keys on fields of an include, unknown cardinalities and key types, and condition fields
that refer to another table are refused. Of the reference scenario's release 2022, 55 of 57 tables
are now accepted; the four with foreign keys cannot be compared with A4H, whose newer copies of
them have none. The probe writes showed the behaviour of section 12.3 again: a write refused on
save left an empty table behind, and activating it reported success.

**Data elements, domains, message classes (2026-12-01).** These have no source; `dataElement`,
`domain` and `messageClass` turn their abapGit metadata into the values that are written, in
plain names independent of the tool that writes them. Built-in types are given by the names the
development interface uses (abapGit writes `STRG`, `RSTR`, `SSTR` for `STRING`, `RAWSTRING`,
`SSTRING`; the table translation uses the same names). What the system would refuse and the files
do not show is reported first: labels longer than their declared length, fixed values longer than
ten characters, message texts longer than 73. Of a message class, the messages of its original
language are written; other languages are named and not written yet. Reference types are refused.
Checked against A4H with the reference scenario's release 2023: 58 of 58 data elements and 7 of 7
message classes are the same as in A4H; of 39 domains 38 are, and one has a value table in A4H
that the files of both releases lack.

**Source-based objects and service bindings (2026-12-02).** `sourceObject` gives a class,
interface, CDS definition, access control, metadata extension, behaviour definition or service
definition as its description and its source parts, by the names the development interface uses
(abapGit's `locals_def`, `locals_imp`, `macros`, `testclasses` of a class become `definitions`,
`implementations`, `macros`, `testclasses`), main source first, line ends as the system keeps
them. A class also carries its category, and a behaviour pool the behaviour definition it
implements; a CDS and a service definition carry the kind of source from the metadata. The base
information abapGit writes next to a CDS definition is derived by the system and not written. A
file the type does not have, a missing source, and a description that is missing or longer than
60 characters are reported. `serviceBinding` gives a binding as its OData version (V2 or V4),
category (user interface or web API), service name and version, and service definition; other
binding types and more than one service version are refused. Checked against A4H, whose copy of
the reference scenario is a mix of releases (its CDS definitions match release 2025, its classes
release 2023): all 177 objects of release 2023 and 232 of release 2025 are translated without a
refusal; every object is identical to A4H in source and description in at least one of the two
releases, except four that match neither: one binding whose description in A4H ends with a full
stop, and three service definitions with blanks for alignment or an added `provider contracts` line
in A4H. Those are changes made in the system, not in the translation.

**Deployment (2026-12-03).** `packages/abap-deploy` plans and carries out a deployment as section
7.5 describes it, and `packages/adapter-arc1` writes through ARC-1's server. Tested on A4H with
ARC-1 1.11.0, in the local package `$ECF_T1`, from folders of abapGit files:

- A first revision of 14 objects of eleven types (domain, two data elements, table with technical
  settings, message class, interface, CDS view entity, access control, metadata extension, three
  classes of which one has tests, service definition, service binding) was created, activated in
  one activation, read back and checked in 41 seconds, 21 of them for the activation. The same
  deployment again wrote nothing and took 9 seconds.
- A second revision changed a domain, the table and its settings, the message class (a message
  removed, one added), the view and two classes, and deleted a class after its user no longer used
  it: 17 seconds.
- A revision with a compile error in a changed class and a new class: nothing was activated, the
  class with the error was named with part, line and column, the new class was removed again, and
  the changed class was put back as it was.
- A class whose source the system refused when it was saved: the system kept it as an empty
  template, and the deployment removed it.
- A failing unit test and an ATC finding were reported with what the system said; a class without
  tests was reported as that.
- A deletion of a class that another class outside the revision uses was refused before anything
  was written. Deleting all objects again, in the reverse order of writing, left nothing behind.

The same revisions were then deployed to a package that records changes, `ZECF_T1` (software
component HOME, transport layer ZDEV with the target DEV), with a transport request:

- The deployment created the package itself, with the software component and transport layer it
  was told, and the 14 objects: 43 seconds. The request recorded the package and all 14 objects,
  and three entries the system made itself: the service group and the authorization defaults that
  belong to the service binding, and the technical settings of the table.
- Changes with a deletion, a compile error with a new class, a source the system refused, a
  failing unit test with an ATC finding, and deleting everything went as in the local package. A
  class that was deleted was created again in the same request.
- A sub-package with a class was created inside the package: 4 seconds.
- Without a request, with one that does not exist, with a released one, and with a second open
  request while the first held the objects, the deployment was refused before anything was
  written, in 2 to 3 seconds.

A third package, `ZECF_T2` (software component HOME, no transport layer), takes requests without a
target, which A4H can release (2026-12-04). The first revision was deployed there with a request
the deployment created, and the request was released. The changes of the second revision, with a
second request, were then recorded partly as parts of the objects (section 12.4), and the
deployment found each of them in the request afterwards. A compile error was taken back as before.

**The further object types (2027-01-01, requirements D85).** Each type was created, deployed again
without a change, changed and deleted on A4H through ARC-1 1.11.0, from files as abapGit writes
them (`packages/adapter-arc1/contract/objects.contract.test.ts` and `deployment.contract.test.ts`),
and one of each group in a package that records changes:

| Type | What is written | Proved on A4H |
| --- | --- | --- |
| PROG | Reports, includes and module pools without screens; title, text symbols and selection texts | Yes |
| FUGR | Group, includes, function modules with their processing type, text elements | Yes |
| CLAS | In addition to the first milestone: text symbols | Yes |
| TTYP, ENQU | Standard table types with the default key; lock objects with modes, parameters and the flag for remote calls | Yes |
| ENHO | BAdI implementations with their filters | Yes |
| SKTD | Knowledge transfer documents of an object and its nodes, not of classes | Yes |
| DRTY, DSFD, DTSC, DTDC, DESD | CDS simple types, scalar functions, static and dynamic caches, external schemas | Yes |
| SAJC, SAJT, APLO, COTA, RONT, NONT | Job catalog entries and templates, application log objects, communication targets, SAP object types and node types | Yes |
| EVTB, SMBC | Event bindings, business configuration maintenance objects | Stored; the system refused to activate the samples for reasons of their own |
| UIAD | App descriptor items of the launchpad | No: A4H does not allow the kind of app |

What the system does on its own decides how some of them are written:

- **Written and activated one by one after everything else:** a job catalog entry needs its class
  active, a template needs its catalog entry active, and the nodes of a document exist only for an
  active object. When one of these fails, only that object is taken back; the rest is active.
- **The class of a communication target** is made and deleted by the system with the target. ECF
  leaves it out and says so.
- **The parameters of a lock object:** the system adds missing key fields as wanted when it saves.
  The deployment switches them off again with a second write.
- **Where nothing tells who uses an object:** for application log objects the system has no list of
  uses. The report says that this could not be checked before a deletion.

**The checks without a system and the new types.** abaplint does not know some of them and called
each of their files an error; ECF reports them as not checked. The transpiler of the unit tests
stops at types it does not know, which would have left every class of the repository untested:
their files are not given to it.

**The limits of ARC-1 for requests.** ARC-1 takes 600 requests in a minute from one address as it
is delivered, and can limit the calls of a user as well. A refused request was not carried out, so
ECF waits and makes it again, for three minutes at most. Found when two test suites ran at the
same time: without waiting, a deployment would have ended half way, and taking back what it wrote
would have been refused as well.

These cases are kept as tests: against a stand-in for the system that behaves as A4H was seen to,
and, where a system is configured, as contract tests against it (eleven cases with five classes, 45
seconds on A4H; four of them need a package that records changes).

Not built or not tested yet in the deployment:

- Which request belongs to a work item (DEP-07): creating a request and deploying with one are
  built, the step executor decides when.
- Deleting a package and moving an object to another package are refused.
- Behaviour definitions and structures are written like the other source objects and were not
  tried on A4H. A service binding is written and not published.
- The description of an existing source object is not changed, and a part of a class that the
  files no longer have is not emptied; the report notes the first.
- The checks of step 3 of section 7.5 and the time limit of a step come with the step executor.

Still open: search help assignments (`with value help`), currency and quantity reference fields, includes
and appends, indexes and texts in further languages, none of which the sample contained; and the
comparison with files written by abapGit itself. The samples were abapGit-format files from the
workspace, and at least one was written by hand. abapGit on A4H is installed as its standalone
program, which offers no interface to call from outside.

The reverse direction, from system to abapGit files, is needed when a project is first brought into
git. In M1 this is done once with abapGit itself, outside ECF. Whether an existing open-source
parser of abapGit files can carry the reading side is the first question of spike SP-2.

### 10.4 Build order

Each package ends with something that runs and is tested.

| # | Work package | Contains | Depends on |
| --- | --- | --- | --- |
| 0 | Spikes | Section 12 | none |
| 1 | Foundation | Repository, build, quality gates, CAP skeleton on PostgreSQL, deployment to BTP, sign-in, roles, audit table with chain, structured logs | none |
| 2 | Cloud ALM client | Extraction from calmcp into a package, request budget, contract tests against the tenant | none |
| 3 | Reading and state | Scheduled reading, state store, transition detection, own-write recognition | 1, 2 |
| 4 | Templates and run engine | Schema, validator, engine with durable execution, deadlines, parked messages | 1 |
| 5 | Text step and visibility | Agent port, Messages adapter, requirement review, activity entry, link, tag | 3, 4 |
| 6 | GitHub adapter, part one | App, tokens, reading files and revisions, branch, commit, pull request, approvals as gate decisions, check run, protection check, account mapping, reading at intervals, endpoint for webhooks | 1 |
| 6a | AI code review | Review of the run's pull request in the backend, repository tools, comparison with the system, check and comment, return to the review on a new commit (section 7.10). Built on 2026-12-05 | 5, 6 |
| 7 | Step runner and workflows | GitHub adapter, part two (dispatch, workflow runs, artifacts); step CLI, image, central workflow, job identity verification, agent step with patch output, patch policy and commit. Built on 2026-12-06 for the generation of code (section 7.12): adapter, step program, the two workflows, rules for a change, commit and pull request. The design stage was built on 2026-12-08, in the backend (section 7.13). Open: the image, the report with the job identity token | 4, 6 |
| 8 | ABAP offline | abaplint, transpiled unit tests, common finding format. Built on 2026-12-09 (section 7.15): abaplint in the backend, the unit tests in a job of the pipeline. Open: the ABAP cleaner, a standard export | 7 |
| 9 | ABAP system | abapGit translator, deploy through ARC-1, activation, ATC, ABAP Unit, transport request. The step that deploys in a run, with the manifest, was built on 2026-12-05 (section 7.11) | 4; 6 for revisions from git |
| 10 | UI | Work list, run view, diff view with findings. Built on 2026-12-09 (section 7.16), after spike SP-5 (section 12.7). Open: sign-in through the application router, the UI5 tooling for deployment. Since 2026-12-23 people sign in through the application router on BTP (point 144); the UI is still built by `app/ecf/build.mjs`, not by the UI5 tooling | 4, 6 |
| 11 | Hardening and end to end | Security tests, end-to-end run, installation guide. The security tests were built on 2026-12-10 (section 8.7), the test that kills an instance during a run (section 7.1) and the end-to-end run as a script (section 10.5) on 2026-12-11. Open: the deployment to BTP (decided on 2026-12-10: to the BTP account of consetto, at a later time), the installation guide. The guide was written on 2026-12-11 (`docs/installation-btp.md`, point 114), and ECF was deployed to BTP with it for the first time on 2026-12-23 (point 144) | all |

The order after part one of the GitHub adapter is the code review (6a, built), then the deployment
step (section 11, point 33). Package 9 no longer depends on the step runner: deployment runs in the backend (section 11,
point 22). Its translator and its deployment were built before the GitHub adapter, working from
folders of files (section 10.3).

The AI code review runs in the backend (section 11, point 30) and needs part one of the GitHub
adapter only, not the step runner.

Packages 2, 4 and 6 can start in parallel after the foundation. The first demonstrable result is
package 5: a requirement reviewed in Cloud ALM without any code.

### 10.5 Done means

- The end-to-end run of 10.1 passes on the test tenant, a test repository and A4H, started only by changes in Cloud ALM and decisions in Cloud ALM and GitHub.
- Every security test of section 8.7 fails the attack.
- Killing a backend instance at any point of the run changes nothing in the outcome.
- The audit record of the run verifies, and the run view shows every artifact, finding and decision with its origin.
- A second person can install ECF from the guide.

**The end-to-end run as a script** (built on 2026-12-11, work package 11; `dev/end-to-end.ts`,
`docs/development.md`). It carries one requirement through the template `abap-feature` of the project on the
real systems: the test tenant of Cloud ALM, the test repository with its pipelines, the model,
and A4H through ARC-1, in the roles sandbox and development. The script plays the people and
nothing else. It writes a requirement for a class of a new name into Cloud ALM and sets it to
"Ready for Approval", approves it there, approves and merges the pull requests of the design and
of the code with the GitHub account of a person ECF knows as a reviewer, and waits for ECF in
between. Two things it does in ECF itself: it starts the design stage and the implementation
stage as a developer, because ECF has no directory of persons yet by which it could take the
assignee of the requirement for that (section 11, point 113). So the first sentence above holds
with these two starts.

At the end the script checks what the run left behind, each point against the system that holds
it:

| Where | What is checked |
| --- | --- |
| ECF | The run completed. The audit record verifies. Three decisions of people: the requirement in Cloud ALM, the design and the code in pull requests. A record of every result: requirement review, design, code change, offline check, code review, system check. Every result of an agent names the call it came from. The class is noted as deployed by the run |
| Cloud ALM | The requirement is approved, carries ECF's review as a comment and links to the run. One feature is linked to it and is in implementation |
| GitHub | Two pull requests, both merged into the governing branch. The pull request of the code shows the three checks of ECF as passed |
| SAP system | The approved commit was deployed to the development system on a transport request and its checks passed. Read through ARC-1, the system holds the class |

Run twice on 2026-12-11 against the local backend. Each run took 9 minutes and four calls of
agents, for 0.73 and 0.69 US dollars: the requirement review, the design, the code in a job of the
pipeline, the code review. The template of the test project also checks in the sandbox before the
approval, so each run deployed twice: to the sandbox with a restore, and to the development
system on a transport request.

| Run | Result |
| --- | --- |
| First | Completed, 13 of 14 points. The record of the design did not name the call of the agent it came from; its draft did. Repaired: the record carries the call of its draft. |
| Second | Completed, all 14 points. |

Both runs used the pipelines with the actions pinned by commit (section 8.7), so that change is
proven with them. `--check <run>` checks a finished run again without starting one.

## 11. Points confirmed by the product owner

All eight were confirmed on 2026-11-28 as proposed.

| # | Point | Confirmed as |
| --- | --- | --- |
| 1 | **Run tokens.** D29 says CI runners use run tokens issued by ECF. The design has the job prove itself with the identity token of its CI system, and ECF then grants the right to report for that run. No secret is stored in the repository. | Confirm this as the way run tokens are obtained. For CI systems without such tokens, a stored secret per repository remains the fallback. |
| 2 | **The agent does not push.** It returns a patch and ECF commits it. COD-01 said generation happens "on a branch"; the branch still exists, but only ECF writes to it. | Confirm. It is the strongest single control in the design. |
| 3 | **A central workflows repository** in the customer's GitHub organisation, and runner groups restricted to it. This is set-up work for every customer. | Confirm; the installation guide automates what it can. |
| 4 | **PostgreSQL** instead of SAP HANA Cloud. Prices and plans on BTP were not verified. | Confirm PostgreSQL; check the BTP plan before the foundation package. |
| 5 | **XSUAA stays** although CAP's documentation now advises new projects to start with IAS. | Keep D29; the choice is isolated and can change later. |
| 6 | **BAdI implementations directly after M1**, not inside it. | Confirm, or move them in at the cost of a larger translator. |
| 7 | **The design draft runs in the runner**, because it needs the repository and the system context; D9 placed text-only steps in the backend. | Confirm that a design draft counts as a step that reads a repository. Changed on 2026-12-08 by point 71: it runs in the backend, which reads both. |
| 8 | **First import of an existing project into git** is done once with abapGit outside ECF. | Confirm for M1. |

Confirmed on 2026-11-30, before work package 4, as proposed:

| # | Point | Confirmed as |
| --- | --- | --- |
| 9 | **Form of templates.** D20 says templates are text in git and names no format. | YAML in a strict form, checked against a published schema (requirements D39). |
| 10 | **One start, and gates as the only place a run waits.** TPL-04 gave every stage an entry trigger; in the process of the first milestone every later trigger is the gate of the stage before it. | A template has one start and its stages follow in order. A run for a work item that is already past the start is started by hand. |
| 11 | **No expressions.** Routing and gates need conditions, and TPL-06 forbids scripts. | A condition is always "this declared result of a step is one of these listed values", so that every stage can be proven reachable and every loop bounded. |
| 12 | **Who started generation, when the start is a change in Cloud ALM.** A task returns no field that says who changed it. | Cloud ALM's authorisations decide who can make the change; the assignee answers when ECF knows them with the role, otherwise a developer starts the stage in ECF (requirements D40). How an assignee is matched to a person of ECF is still to be checked on the tenant. |
| 13 | **Scope of work package 4.** | Templates from a folder until the git provider adapter exists; activation by a process admin through a service; the complete engine, with stand-ins for the steps. |
| 14 | **Cost limits.** The Claude interface enforces none in money. | ECF keeps them, and refuses a limit it cannot keep (requirements D41). |

Confirmed on 2026-11-30, before work package 5:

| # | Point | Confirmed as |
| --- | --- | --- |
| 15 | **Model and provider** of the text step. | The Claude API directly, the model a setting, Claude Opus 5.5 by default. SAP AI Core's generative AI hub follows when a subaccount with it exists (requirements D43). |
| 16 | **The key.** | A key of the organisation in a file outside every repository, passed to the backend as environment; ECF never stores, logs or shows it. On BTP the credential store. |
| 17 | **What the requirement review reads.** | The requirement, the titles of the other requirements, guidelines, everything linked to the requirement, and the repository. The repository follows when ECF is connected to git; until then a review says that it did not see the code (requirements D42). |
| 18 | **What ECF writes to the requirement.** | One comment per stage in a fixed layout, changed in place when the review is repeated; a link "ECF run"; the tag `ECF`. |
| 19 | **A model that declines.** | The request is passed on to another Claude model, the answering model is recorded, and a setting switches it off. |

Confirmed on 2026-12-01:

| # | Point | Confirmed as |
| --- | --- | --- |
| 20 | **How a review gets facts from the SAP system.** Proposed: lookups by a step without an agent. | The product owner chose the agent in the backend with ARC-1 as tool server, read-only, switched on per step by configuration (requirements D44, AD-18). To be designed with its work package: the loop under the cost limit, the tools offered, how results are fenced as material, and the set-up of ARC-1 on BTP with the Cloud Connector. This needs a path from BTP to an on-premise system, which the design did not need before (NFR-08). |

Confirmed on 2026-12-03, after the deployment tests of section 12.4:

| # | Point | Confirmed as |
| --- | --- | --- |
| 21 | **How ECF calls ARC-1 for writing.** AD-13 named ARC-1's command line. | ARC-1's server, called with a key, through `packages/adapter-arc1`; a second key that may write to the packages of the project. ECF holds no credential of the SAP system for deployment either (NFR-03). ARC-1 cannot be imported as a module: its exported interface reads only and is experimental. |
| 22 | **Where deployment and system checks run.** Section 7.5 placed them in a job of the CI runner. | In the backend, as a step of the run engine. No job of a pipeline holds access to the SAP system. Sections 7.5 and 10.4 and AD-13 are to be rewritten with the work package. |
| 23 | **Trying a change in the system during an agent step.** Whether the agent gets a tool to deploy and check its patch while it works. | One tool of ECF, "try in the sandbox": the backend deploys the agent's patch with the deployer of point 22 and returns what activation and the system checks found. The agent also gets the reading tools and the check of proposed source without saving. It never gets ARC-1's writing tools. Built with the step runner (work package 7). The tool writes to the sandbox system the project configures. Objects are not created in the development system for trying; a template can allow that explicitly for customers who prefer it (D34), and ECF shows the setting as COD-06 requires. Where no sandbox is configured and the setting is not made, the tool is not offered, and the agent works with reading, the check without saving and the offline checks. The configuration names each system with its role (sandbox or development), the address of ARC-1 for it and the keys; one ARC-1 can serve several systems, each under an address of its own. The deployer takes the system as a parameter. What can serve as a sandbox is in section 12.5. |

Confirmed on 2026-12-04, before work package 6:

| # | Point | Confirmed as |
| --- | --- | --- |
| 24 | **Scope of the GitHub adapter.** The build order had one package. | Two parts. Part one now: the App's sign-in and tokens, reading files and revisions, branches, commits, pull requests, approvals as gate decisions, check results on a commit, the protection check, account mapping. Part two with the step runner: starting workflow runs, reading them, fetching their results. The deployment step can then follow part one, while A4H still runs. |
| 25 | **The GitHub App.** | Registered by the product owner in the `consetto` organisation, installable on that account only, installed on the test repositories. Repository permissions: contents, pull requests, checks, commit statuses and actions read and write; administration and metadata read; no permission for workflow files (AD-06). The private key stays in a file outside every repository. |
| 26 | **Events without a public address.** The backend runs on a developer machine, which GitHub cannot reach. | ECF reads at intervals what its runs wait for, as it does with Cloud ALM (GIT-07). The endpoint for webhooks is built and tested with signed sample deliveries and goes live when ECF has a public address. No tunnel service. |
| 27 | **Branch protection on the free plan.** It offers none for private repositories (section 12.1). | A small public repository, `consetto/ecf-protection-test`, for the case that the branch is protected; `consetto/test-repo` shows the refusal. |
| 28 | **Where templates and the manifest live.** | Under `.ecf/` in the repository of the project, read from the protected branch (requirements D20). The manifest names the root package of each folder and, per role of a system, the software component and transport layer of the packages ECF creates there (GIT-09). |
| 29 | **What the requirement review reads from the repository.** | The files under `.ecf/`, the manifest and the list of the objects by name. No tools to read or search code in git (requirements D42). |
| 30 | **Where the AI code review runs.** Section 10.1 placed it in a job of the CI runner. | In the backend, with tools that read the repository at the reviewed commit and, where the template allows it, the SAP system (requirements D47, AD-19). It reviews the solution as it is stored in git, before it is deployed. Known exposure: generated code is untrusted and is read by an agent that can read the system; the limits are those of AD-18. |
| 31 | **Tests against GitHub.** | The contract tests write to `consetto/test-repo`: branches named `ecf-test/…`, commits on them and pull requests, all closed and deleted again. They never write to `main`. |

Also confirmed: an approval of a pull request counts only from a GitHub account that a
system admin has mapped to a user of ECF (GOV-11); ECF never merges (GOV-12); ECF reads files and
revisions through GitHub's interface and keeps no clone in the backend.

Answered on 2026-12-05, after part one ran against GitHub (section 7.9):

| # | Point | Answer |
| --- | --- | --- |
| 32 | **Roles of a mapped account.** The backend has no directory of users, and a reviewer in a pull request is not signed in to ECF. | The system admin who maps an account of the provider to a person of ECF also confirms the roles that person holds, as built. Linking by the person while signed in is not built. |
| 33 | **Order after part one.** | The code review step next (requirements D47), tested on a pull request written by hand; the deployment step after it. |

Answered on 2026-12-05, before the code review step is built (requirements D48):

| # | Point | Answer |
| --- | --- | --- |
| 34 | **Which pull request the review reads.** In part one a pull request is attached to the stage a run is in and decides only that stage's gate. | A pull request belongs to the run, one per run. The review reads its head commit against the point where the branch left its target, and records that commit. Without a pull request the step fails and says so. |
| 35 | **Where the rules of the review come from.** | From the protected branch only, never from the reviewed branch: a change cannot rewrite the rules it is judged by. Everything on the reviewed branch is material. In addition, Cloud ALM documents that the process admin names per template or project count as project knowledge (requirements AI-07): handed over as guidelines to check against, fenced, with the version read recorded. The role and the form of the answer stay in git. |
| 36 | **What the agent is handed.** | The requirement and this run's requirement review; the design file where the template names one; every changed text file, ABAP files by object, as the difference and, while the change is small, in full; tools to list, read and search the reviewed revision; lookups in the SAP system where the template allows them. |
| 37 | **Comparing git with the system** (proposed by the product owner; requirements TEC-06 brought forward). | In three parts. ECF detects, without an agent, where an object the change touches is active in the system in another version than the branch started from. The agent judges which side to take or how to combine them, as a finding with the suggested code. Nobody but the next generation round or a person writes it to git, and it is reviewed again. A difference is an error finding. Switched on with the lookups in the SAP system. |
| 38 | **The form of the result.** | A verdict; findings with file, line, severity (error, warning, info), topic and a suggested fix; for each acceptance criterion: met, not met, cannot tell. |
| 39 | **What blocks, and who can overrule.** | Errors block unless the template says otherwise, as for check steps, so the process admin chooses per template whether the review blocks or advises. A review that could not read everything is incomplete, never passed. Overruling a single finding with a recorded reason comes with the UI. |
| 40 | **Where the result is shown.** | The template says it for the step: as a check on the reviewed commit with the findings at their lines, as one comment in the pull request that ECF updates in place, or both. Findings as suggestions a person applies with one click are left for later: GitHub takes them only on lines the change touched. |
| 41 | **A commit after the review.** | A review holds for its commit. When ECF reads a new head after the review passed, the run returns to the review stage as a new round, counted against the limit of the stage. An approval of a commit that was not reviewed does not pass the gate. The deployment step will use the same rule. |
| 42 | **The test on real systems.** | In `consetto/test-repo`: a small ABAP package on the branch `ecf-test/review-base` and a change with three planted defects on a second `ecf-test/…` branch; both stay. The App opens the pull request, so that the product owner can approve and merge it. A requirement in the Cloud ALM test tenant, marked as a test. Real calls to Claude, limited to 3 US dollars a review and about 10 in total. Lookups in A4H through a local ARC-1 server. |

Settled while building, on 2026-12-05, and open to the product owner's review:

| # | Point | Answer |
| --- | --- | --- |
| 43 | **A blocked review of a change a person writes.** Returning to the review at once would judge the same commit again. | A gate can say `onReject: { returnTo: <stage>, after: commit }`: the run waits (status `awaiting-change`) until its pull request points to another commit, then enters the stage again. The delivered template uses it. Where an agent generates, `returnTo` without `after` stays right: the generator makes the next commit. |
| 44 | **When a difference to the system is settled.** After the author takes the system's change over, the system still differs from the commit the branch started from. | A part is in order when the reviewed commit contains what was done in the system: every line added there, none removed there. Found on the real system in the second round of the test. |
| 45 | **The governing branch of a project.** The test needed pull requests to another branch than the default one. | The system admin can name the branch when connecting the repository; the default branch otherwise. |
| 46 | **A run without a pull request.** | The review step fails and says so (point 34), and starts by itself when a developer attaches the pull request. |

Answered on 2026-12-05, before the deployment step was built (requirements D49). The product
owner answered points 47 to 52 and asked to proceed; points 53 to 55 were built as proposed and
confirmed by the product owner on 2026-12-06:

| # | Point | Answer |
| --- | --- | --- |
| 47 | **Which system a step deploys to.** | A system admin names one system per role for a project: sandbox, development, or both. The step's target picks the system. Reviews read the development system where one is named, the sandbox otherwise. |
| 48 | **The manifest.** | One root package for the starting folder, optionally another per role, packages of single folders, and per role the software component and transport layer of new packages (section 7.11). |
| 49 | **The transport request.** | Two ways, by configuration (product owner): the request is created in Cloud ALM for the feature, or ECF creates it and a person assigns it in Cloud ALM. The step says which with `transport`. In the first case a developer names the request for the run until ECF can read it from the feature. |
| 50 | **Which commit, and what ECF remembers.** | The reviewed commit. ECF records per run and system what it deployed; the next deployment and the review's comparison work against that. |
| 51 | **Two runs on the same object.** | ECF refuses to deploy over another version that another open run has deployed to the same system. The product owner wants to check this later in practice. |
| 52 | **Unapproved code and the status of the work item.** | Unapproved code goes to a sandbox unless the template allows otherwise (D34). The step lists the statuses of the work item that allow the deployment; required for the development system. |
| 53 | **Checks and what blocks.** | Syntax, ABAP Unit, ATC by name; errors block by default; a reason in the change blocks, another reason fails the step for a retry; the result is a check in the pull request. |
| 54 | **A run that ends without a merge.** | Nothing is restored. ECF says what each run left in which system. |
| 55 | **The test on real systems.** | A4H under two names for the two roles, the test packages `$ECF_T1` and `ZECF_T1`, one transport request created by ECF. |

Settled while building the deployment step:

| # | Point | Answer |
| --- | --- | --- |
| 56 | **A system has one role.** A4H had to be both. | The installation can configure the same system under two names with different roles. The collision check of point 51 goes by the name, so it does not see across the two names; a real landscape has two systems. |
| 57 | **A run without a review.** | The system check is then what judges a commit first, and a commit after it sends the run back to it. |
| 58 | **What a blocked system check returns to.** | In the delivered template, to the review, after a commit: the repair is reviewed before it is deployed. |
| 59 | **Where the agent job runs** (spike SP-4, section 12.6; confirmed on 2026-12-06). The design had it in a container on a single-use runner. The agent's sandbox does not start in an ordinary container. | The job runs on the single-use machine directly: a machine that is created for one job and destroyed after it, as every job on GitHub's own runners gets. The two layers are that machine around the job and the agent's sandbox around every command. A runner that takes job after job does not qualify; the installation guide requires a machine per job, and states what the sandbox needs where runners are containers. |
| 60 | **How the agent gets the model key** (spike SP-4; confirmed on 2026-12-06). A command that can read the key could write it into the change, and ECF would commit it. The agent product's option that removes credentials from commands let commands write outside the working copy. | The key is not in the environment. The agent product fetches it through a helper from a file, and the sandbox hides that file's folder from commands. The product's option is not used. Its setting that removes single named variables from commands is tried when the step is built, as a second layer. |
| 61 | **Which commands the agent may run** (spike SP-4; confirmed on 2026-12-06). The design had a fixed list of check commands. With a list of one command the same change took twice the turns and the cost; with the sandbox working, the list protects nothing the sandbox leaves open, and it is a second layer if the sandbox has a hole. | Commands are free inside the sandbox by default. A step in a template may name a list of commands; then the agent runs only these and commands that only read. |
| 62 | **Work of a run that hit a limit** (spike SP-4; confirmed on 2026-12-06). A run at its turn, cost or time limit can leave a change in the working copy, without the check run and without a result. | The step fails with the limit as its reason and the cost recorded. The partial patch is kept with the step's record as evidence and is not committed. A retry starts fresh; continuing the earlier session is a later optimisation. |
| 63 | **How the result of a job comes back** (confirmed on 2026-12-06). The design has the job report to ECF with its identity token. The backend of the first installations runs where a runner cannot reach it. | ECF reads the run of the pipeline it started, at intervals, and fetches the result the job stored. It takes a result only from that run, and only when the run called the agent workflow at a commit the caller pinned. The report by the job follows when ECF has a public address; deploying the backend to BTP for it was offered and set aside, because it would put the path from BTP to the SAP system in front of the work that needs A4H. |
| 64 | **Where the job runs first** (confirmed on 2026-12-06). | On GitHub's own runners. A runner of the customer follows; that a job's network reaches the model endpoint only cannot be enforced on GitHub's runners and stays a requirement for the customer's own. |
| 65 | **Where the step's code lives** (confirmed on 2026-12-06). The requirements ask for one container image (GIT-05). | No image yet. The pinned workflow installs a pinned version of the agent product and runs a step program that lies beside the workflow, at the commit of the workflow. The image follows when the steps are stable. |
| 66 | **What is generated first** (confirmed on 2026-12-06). M1 has two generating stages, the design and the code. | The code, from the requirement and its review. The design stage reuses the same mechanics afterwards. As built (point 71): it shares the rules, the commit and the pull request, and the agent works in the backend. |
| 67 | **Checks while the agent works** (confirmed on 2026-12-06). | abaplint in the job, with the configuration of the protected branch, as the first offline check. What the system says comes through the outer loop: when the review or the system check blocks, the run returns to the generation, and the next job gets the findings. |
| 68 | **Branch, commit and pull request** (confirmed on 2026-12-06). | One branch per work item, `ecf/<display id>-<short title>`. Commits by the App, with labelled lines for the work item and the run. A pull request against the governing branch, opened by ECF and attached to the run. A change is refused as a whole when it touches governing files or leaves the folders of development objects. |
| 69 | **Who answers for generated code, for now** (confirmed on 2026-12-06). | A developer starts the generating stage by hand and is the accountable person. Matching the assignee of Cloud ALM to a person of ECF comes with sign-in. |
| 70 | **One pull request or two** (confirmed on 2026-12-08). A run had one pull request (point 34). The requirements propose the design as a pull request whose merge approves it (SOL-03), and the code gets one as well. | Two, one after the other. A run has one pull request at a time: the design's is merged before the code's is opened, so the approved design is on the governing branch before code is written. |
| 71 | **Where the design draft runs** (confirmed on 2026-12-08; changes points 7 and 66). It was to run in the runner, because it needs the repository. Since then the backend reads the repository too, and an agent in the runner reaches no SAP system (point 60 and D50). | In the backend. The agent reads the repository and the SAP system through tools that only read, and returns the design; ECF commits the file with the rules, the commit and the pull request of the generating step. A design for SAP has to know which objects exist and what is released. |
| 72 | **The design stage in detail** (confirmed on 2026-12-08). | One Markdown file, `docs/design/<display id>.md`, with the parts the requirements name; the step may touch this file and no other. An architect who wants changes comments or changes the file in the pull request; closing it without a merge stops the run; regenerating from comments comes later. The feature in Cloud ALM is a step of its own, later. The delivered template for the whole chain is `abap-feature`. |
| 73 | **The feature of a run: when, and which** (confirmed on 2026-12-08). The first milestone creates a feature after the design is approved. People can create features in Cloud ALM at any time, so one may exist already. | After the design is approved, as a stage of its own. ECF takes the feature an earlier run created for the requirement, else the one a person linked when exactly one is linked, and creates one only when there is none. With several linked features a developer names one. |
| 74 | **What ECF writes into a feature** (confirmed on 2026-12-08). | Into a new one: the title of the requirement, the summary of the approved design, priority, release and scope of the requirement where set, links to the run and to the design's pull request, and the link to the requirement. Status and responsible person stay as Cloud ALM sets them. Later the pull request of the code as a link. No comment on the requirement for it, and none on the feature (D26). |
| 75 | **The status of the feature** (decided by the product owner on 2026-12-08). Proposed was to change no status before deployment and tracking are built. | The feature switches at least to "in implementation" when code of the run is on a transport request. ECF sets it then, from a status before that, and moves it no further. |
| 76 | **Requirements and features linked through user stories** (product owner, 2026-12-08). Cloud ALM also lets a feature be linked to a user story of a requirement instead of the requirement itself. | To be considered at some point, not necessarily for the first release. ECF reads the features linked to the requirement directly, and says so where it finds none. Reading the transport request of a feature from Cloud ALM also waits: A4H is not connected to Cloud ALM. |
| 77 | **When code reaches the development system** (decided by the product owner on 2026-12-08). The delivered templates checked code in the sandbox before the approval and never brought it into the development system; a test variant brought code there before anyone had approved it, with the explicit setting of D34. | The default order is: the code is in git, people approve and merge its pull request, and then ECF brings the approved commit onto a transport request in the development system, also where a project has no sandbox. A sandbox check before the approval is an addition a project with a sandbox makes. No delivered template uses `unapproved: allow`. |
| 78 | **Where abaplint runs** (confirmed on 2026-12-09). The design placed all offline checks in the runner (section 5.3). | In the backend. It reads the commit and executes nothing of it, so it needs no job; the result is there in seconds. |
| 79 | **Where the unit tests run** (confirmed on 2026-12-09). | In a job of their own in the repository's pipeline, without a model key and without any secret, started and read like the agent job. They execute code of the change and therefore never run in the backend. |
| 80 | **Tests that cannot run without a system** (confirmed on 2026-12-09). | The tests run one by one. A test that needs what only a system has is reported as "not run" with the reason and does not stop the stage by default; the template can make it stop. It is never shown as passed. |
| 81 | **What counts of abaplint** (confirmed on 2026-12-09). | It checks the whole revision. Only findings in files the change touches count and are shown at their lines; the rest is a number. |
| 82 | **Configuration and versions** (confirmed on 2026-12-09). | `abaplint.json` from the governing branch; without one, a configuration delivered with ECF, and the result says so. The library the unit tests run on is pinned to a commit, the transpiler to a version. |
| 83 | **When the checks run** (confirmed on 2026-12-09). | For code of an agent right after the generation and before the AI review: blocked code goes back to the agent, and no review is paid for. For a pull request of a person before the AI review, and the run waits for a commit. The check in the pull request is named "ECF offline check". |
| 84 | **One finding format** (confirmed on 2026-12-09). | The format of the system's checks, with the rule added, for all checks. An export in a standard format follows later. |
| 85 | **ABAP cleaner** (confirmed on 2026-12-09). TEC-01 names it among the offline tools. | It waits. |
| 86 | **Spike SP-5 before the views** (confirmed on 2026-12-09). | Run first; result in section 12.7. |
| 87 | **The editor of the diff view** (confirmed on 2026-12-09). D37 asks for an existing open-source editor with a diff view and ABAP highlighting. | Monaco. CDS highlighting follows in release 1, as UI-10 allows; the spike showed that a small grammar of ECF's own is enough. |
| 88 | **What the work list shows** (confirmed on 2026-12-09). UI-07 speaks of runs waiting for the decision of the signed-in user. | Every way a run waits for a person: a stage to start, a pull request to approve, a commit after a block, a failed step, a feature or a transport request to name; each with what is asked and since when. "Mine" is what I am accountable for or what my role may do; a switch shows all waiting runs of my projects. An approval links to the pull request. |
| 89 | **Actions in the run view** (confirmed on 2026-12-09). | The actions the backend has, as buttons by role and by the state of the run: start a run, start a stage, retry, pause, resume, cancel, attach a pull request, name a feature, name a transport request. No new actions. |
| 90 | **How the run view stays current** (confirmed on 2026-12-09). | It reads again every 15 seconds while the run is active. No push connection. |
| 91 | **Navigation and look in the first milestone** (confirmed on 2026-12-09). UI-03, the home page with tiles and the project selector in the header, is release 1. | One application with two entries, "My work" as the start page and "Runs", and a filter for the project in the lists. Horizon, light or dark as the browser says. The logo of ECF, and a text that says it is no SAP product. |
| 92 | **Sign-in while building** (confirmed on 2026-12-09). | The UI is built and tested locally with the users of the configuration file. The application router and XSUAA come with the deployment, in package 11. |
| 93 | **Links into the UI** (confirmed on 2026-12-09). ECF already writes `/runs/<id>` into checks and into Cloud ALM (UI-17). | That address stays: the backend redirects it to the page of the run. A finding links to its line in the diff view. |
| 94 | **Smaller points of the UI** (confirmed on 2026-12-09). | Texts in English, kept in text files so that translations can follow. UI5 from SAP's delivery network at a pinned long-term version. The diff view shows the pull request of the run at its reviewed commit against its base, side by side, with the findings of the offline check, the AI review and the system check. A few automated tests in a real browser against the local backend. |
| 95 | **When a sandbox is restored** (confirmed on 2026-12-09). COD-07 says after the check, DEP-10 after a failure. | After every check in a sandbox, passed or not. The result stays in the run. |
| 96 | **Restored to what** (confirmed on 2026-12-09). | To the commit the change started from. A failed restore fails the step, says what is left, and leaves those objects reserved for the run. |
| 97 | **Smaller points of the restore** (confirmed on 2026-12-09). | It is recorded like a deployment, so the page of the run shows it. A template can switch it off for a sandbox that should keep the objects (`restore: keep`). |
| 98 | **The ATC in the delivered templates** (confirmed on 2026-12-09). | In the delivery to the development system and in the optional sandbox check, with the default variant of the system unless the template names one; errors block. |
| 99 | **Trying a change while the agent works** (confirmed on 2026-12-09; point 23, D46). The job would have to call the backend, which needs an address the pipeline reaches and the identity token of the job. | Not now; after the deployment of ECF (package 11). Until then the system's findings reach the agent through the sandbox check and the return of the run. |
| 100 | **An ATC variant that has nothing for an object type** (found in the real test, confirmed on 2026-12-10). With the classic variant `DEFAULT`, A4H reports no processed object for a CDS view; the check counts as not run and the stage never passes. | The template can name object types the ATC is left out for (`atcExcept: [DDLS]`). ECF does not ask the system for these objects and lists them as left out, never as passed. A setting that lets any check that did not run pass on was not built: ECF cannot tell "nothing to check" from "the run broke". |
| 101 | **An agent that changes nothing** (found in the real test, confirmed on 2026-12-10). Sent back with findings of the ATC, the agent changed no file and said why: the findings came from what the approved design accepts. ECF refused the empty change, and what the agent said was only in the log of the pipeline. | The step still fails, because a person has to decide. The reason of the step now holds what the agent said, and its account is kept with the step, as for a change that was refused for another reason. |
| 102 | **Themes** (confirmed on 2026-12-10; UI-02). | Light, dark and the two high-contrast Horizon themes, or "as my device". Kept per user in ECF, so the choice follows the person to another browser. The code editor follows the theme. |
| 103 | **Notifications in the UI** (confirmed on 2026-12-10; RUN-06). ECF sent none so far. | A bell in the header with a list: a decision waits for me, a run I answer for failed, a time limit is close. The settings switch each kind on or off. Email follows with the deployment, which brings a mail service. As built, the first kind covers everything that is asked of the person, also a stage to start and a change to push, as the work list does. |
| 104 | **The requirement page is read-only** (confirmed on 2026-12-10; UI-05). | ECF shows the Cloud ALM data with its "as of" time and a link to Cloud ALM; a requirement is changed in Cloud ALM. The actions on the page are ECF's own, such as starting a run. |
| 105 | **Which requirements and features are listed** (confirmed on 2026-12-10). | All that ECF reads from the connected projects, with a column for the ECF state and a filter "with ECF activity". The lists can be filtered by project, and follow the project selector of the header. |
| 106 | **What "versions" of a feature's code are** (confirmed on 2026-12-10). | The files changed for the feature, each with its source as the main branch holds it and its commits. Any two versions can be compared in the diff view. ECF knows only code that went through its runs. |
| 107 | **Which pull requests are listed** (confirmed on 2026-12-10). | Those of ECF's runs, open ones first, with the state of the checks and who must act. Reading all pull requests of the repositories may follow. |
| 108 | **The project selector** (confirmed on 2026-12-10; UI-03). | In the header, with "All projects" as the default. It scopes the numbers of the tiles and every list. |
| 109 | **What a kill of the backend may leave behind** (confirmed on 2026-12-11; section 7.1, the kill test). | The four things ECF cannot find again are accepted: an answer of the model paid twice, a job of the pipeline that runs unread, an empty transport request in the SAP system, and the missing note that ECF set the feature to "in implementation". The empty transport request is not repaired by a search in the system: transport requests will mostly be created from features in Cloud ALM. |
| 110 | **When the kill test runs** (confirmed on 2026-12-11). | By hand, with `npm run test:kill`. It is not part of the build pipeline. |
| 111 | **The actions of the delivered pipelines are pinned by commit** (confirmed on 2026-12-11; section 8.7). | Yes, together with the end-to-end run as a script, so that the test repository is changed once. |
| 112 | **Who approves the pull requests in the end-to-end run** (confirmed on 2026-12-11). | The script, with the GitHub account of the person who runs it, through the `gh` command, and only when it is started with `--approve`. Without it the script waits for a person. |
| 113 | **Who starts the stages in the end-to-end run** (confirmed on 2026-12-11). | The script, as a developer in ECF. ECF has no directory of persons yet, so it cannot take the assignee of the requirement as the accountable person (RUN-11); that comes with the sign-in on BTP. Building the mapping first was not chosen. |
| 114 | **The installation guide is written for BTP** (confirmed on 2026-12-11). A local installation is what a developer of ECF does and is in `docs/development.md`. | The deployment descriptor, the application router and the guide are built first without a Cloud Foundry target; the archive is built locally. The guide counts as untried until it was followed once in the BTP account of consetto. It was followed there on 2026-12-23 (point 144). |
| 115 | **How the backend on BTP reaches the SAP system** (confirmed on 2026-12-11; target architecture). | ARC-1 is installed on BTP as well, in the same account, and reaches the system through the Cloud Connector. ECF calls ARC-1 by its address on BTP with its keys, as before (D17: ARC-1 unchanged). One ARC-1 instance per system, set up for automation: keys, one technical SAP user through a destination, its own limits. |
| 116 | **Where the secrets are on BTP** (confirmed on 2026-12-11; changes section 8.3 for the first deployment). | In user-provided services bound to the backend, one per connection. The Credential Store follows; it is needed, not optional. |
| 117 | **How the UI is served on BTP** (confirmed on 2026-12-11, after the product owner asked for the usual practice). | From the HTML5 application repository behind the standalone application router, as SAP's guides and generators for CAP applications do it and as section 5.1 shows. The router carrying the files itself was the simpler alternative. |
| 118 | **A page for the system admin** (confirmed on 2026-12-11). Without it an installation on BTP is set up by calls with a personal token. | One page with everything the installation guide needs: projects with repository, systems and reading status, process templates for process admins, the accounts of approvers at the git provider, the switch that stops all agents, and a read-only overview of the connections. For an account the system admin types its number at the git provider; a lookup by ECF was not chosen. |
| 119 | **Pages for the auditor and for the queue** (confirmed on 2026-12-11). They were the last things an installation on BTP needed calls with a token for. | A page "Audit record" for auditors: the verification, the events with a search, one event in full, and an export. On the page of the system admin a block "Work of the backend" with the queue. |
| 120 | **The roles follow the people of a project** (decided on 2026-12-12, D61). "Process owner" misled, and one role could both have a requirement reviewed and start the generation of code. | Seven roles: viewer, requirement engineer, developer, reviewer, process admin, system admin, auditor. A run records which role steers it where it is and which role it asks (7.18). Separation of duties as a setting and the accountable person for an approval in Cloud ALM follow as a slice of their own. |
| 121 | **The frame and the home page look like Cloud ALM's launchpad** (asked for on 2026-12-12). The single row with small tabs and UI5's plain tiles looked unfinished beside Cloud ALM. | Two rows and a welcome (7.17). The tiles of ECF's own of this point were taken back with point 123. |
| 122 | **A Markdown file is shown as a page, switchable to its source** (asked for on 2026-12-12). A design is read by people who are not served by its source. | Formatted by default on the page of a feature; HTML in the file is text, and what Markdown becomes is sanitized (7.17). |
| 123 | **The home page uses UI5's own tile** (asked for on 2026-12-13). Beside Cloud ALM's launchpad the tiles of ECF's own, with a colour per area, and the heavy welcome with a light behind it were too much. | The standard tile with a number and a plain heading, as the launchpad has them; the frame of point 121 stays (7.17). |
| 124 | **The pull request to attach is chosen from a list** (asked for on 2026-12-13). The dialog asked for a number, which a person had to look up at the git provider. | The open pull requests of the repository that go into the branch of the project, read from the provider when the list is opened (7.17). |
| 125 | **"About" names who is behind ECF** (asked for on 2026-12-13). | "ECF is an open-source project by Consetto GmbH", and the address of its website as the last line. |
| 126 | **ECF finds the pull request of a run itself** (asked for on 2026-12-13). In the templates for a change a person wrote, the run failed until a developer attached the pull request, and the page did not say how one gets there. | The open pull request that names the work item by its display id in its branch or its title is attached by ECF, when exactly one does and it is no fork; otherwise a developer chooses from the list of point 124 (7.9). |
| 127 | **A failed deployment takes nothing live that it could not put back** (code review of 2026-12-16, H-4). A part that could not be read before it was written was not noted, and taking the deployment back then activated the object with the new part and reported it as put back. | A read that fails ends the deployment before the part is written; only a part the system says it does not have counts as new. An object with a new part is not activated again when the deployment is taken back, and the report says that the system keeps a version that is not active. An object nothing was written to is not activated either. |
| 128 | **Separation of duties for approvals in a pull request** (D61, built on 2026-12-16; code review H-7). Only the account that opened the pull request was left out, so a developer who pushed a commit to a pull request of ECF could approve that commit, and so could a second account of the author. | Strict unless the template says `separation: author` on the approval: no approval counts from a person who opened the pull request, with whichever account, wrote one of its commits, started a stage of the run or answers for one, or started the run. The run says whose approval did not count and why. A pull request that goes into another branch than that of the project decides nothing; merged there, it rejects the gate (7.9). |
| 129 | **Small hardenings from the code review of 2026-12-16.** | The file of a finding is shown only when it is a file of the revision or of the change, and always inside its code span (H-8). The title of a section of a task stays on one heading line, and the title of a Cloud ALM document stands inside the fence (M-1). `.gitattributes`, `.gitmodules`, `CODEOWNERS` and hook configurations govern the process in every folder, and two paths that differ only in case count as one file (M-2, L-5). A limit of rounds on a stage on the way down is held (M-11). With the users of the configuration file the backend answers only requests from its own machine that no proxy passed on, unless `ECF_DEVELOPMENT_SIGN_IN=network` is set (M-5). |
| 130 | **Queued tasks and the queue's transaction** (code review of 2026-12-16, H-1 to H-3, M-37; built on 2026-12-17). No test went through the queue, so three things stayed unseen: a queued task ran as one transaction, a long step stopped all other tasks of the instance, and a scheduled task that had failed often enough was never carried out again. | The work of a queued task runs outside the transaction of its message; a step is started and the queue answered, with a limit of steps per instance; the watch starts a given-up task afresh; a step whose execution was taken from it is told to stop. Tests go through the queue (`test/integration/queue.test.ts`). The pool of database connections waits at most 30 seconds for a connection instead of without end (7.1). |
| 131 | **The agent job and its key** (code review of 2026-12-16, H-6, H-9, M-3, M-9; built on 2026-12-17, tried on a runner on 2026-12-21). The step program read the change with the git directory of the working copy, where a filter is a command git runs for every file it adds: tried on a developer's machine, such a command ran, outside the sandbox. The sandbox keeps commands from writing the configuration of git (section 12.6); for the file tools this was never tried. The model key stayed in its file after the agent had ended and was in the environment of the step program; as a secret of the repository, a workflow on any branch could read it. The jobs installed their tools by version only. A result was taken from a pipeline of the expected name in any repository. | The step program copies the git directory before the agent starts and reads the change with the copy and the attributes of the commit; a run in which the configuration, the hooks or the attributes of git changed returns nothing. The file tools are refused every git directory. The key is a secret of the environment `ecf-agent`, which only the default branch may use; the caller names it for the job and holds no value of it (section 12.6: a called workflow gets a secret only when the caller hands it over by name). A step of its own writes it to a file, the step program refuses to run with a key in its environment and removes the file when the agent has ended. The tools of both jobs come from lockfiles beside the step program, without the scripts of packages; the agent product's own script is run by name. ECF takes a result only from the workflow of the repository itself, or of the one repository the installation names. Tried on a runner of the test repository, from a branch, with the key still a secret of the repository: a generation completed with the new job. The file tools were refused every file below a git directory, also a nested and a new one, by the rule and, without the rule, by the product itself: the second attack was not open in the pinned version. They were refused every file outside the working copy. Commands could not write into the git directory of the working copy or into its copy, found the folder of the key empty, saw no process but their own and had no network. A command can make a folder with a git directory of its own: git names such a folder as a submodule and runs nothing of it, and ECF refuses a change that holds one. The step program does not read the change with a copy of the git directory that changed while the agent ran. In this mode the product gives the agent three tools: commands, reading and editing. Open: the environment of the key, which the plan of the test repository did not offer; a task anybody with the right to start pipelines can hand the agent; a new version of the agent product has to be tried again. For a private repository, GitHub offers the secrets of an environment and its limit to branches with the plans Pro, Team and Enterprise, not with the plan Free. |
| 132 | **The report of the unit tests** (code review of 2026-12-16, M-6; built and tried on a runner on 2026-12-21). The tests of a change run in one process with the program that reports them, and the mark of the report lines stood in the file of that program. Tried with the job as it was, on a runner: a test whose assertion did not hold was reported as passed, by a test class of plain ABAP. The runtime of the transpiler runs a condition given as text (`LOOP … WHERE (text)`) as JavaScript; with that the class read the mark and wrote the report. `MESSAGE` and `WRITE` print to the output the report is read from, so a class that knew the mark needed no JavaScript. A `WRITE` that did not end its line also swallowed the report of its own test, which was then listed as not run. | The tests are started so that no text runs as program code; a test that reaches such a condition is listed as not run, with the reason. A commit in which a source names `@KERNEL` is not translated and none of its tests run. The mark is made for each run, handed to the program on its standard input and read before anything of the change is loaded; it is in no file, argument or variable of the environment. Each line of the report starts on a line of its own. The price: a class with a condition given as text is tested in a system only. Tried on a runner of the test repository, from a branch, with the same classes: the test that failed was reported as failed, the test that tried to write the report as not run, the printed lines were not taken, and a commit with `@KERNEL` had none of its tests run. The same runs showed that the job installs its tools from the lockfile (point 131). Open: what an error of the transpiler or its runtime would allow (section 8.7). |
| 133 | **Who sees a project** (code review of 2026-12-16, H-5; requirements D63; built on 2026-12-21). Every person with a role read every connected project through the run service: its runs, requirements and features, and through them content of the repository and of Cloud ALM that the person has no access to there. A developer could steer runs of every project. The selector of the UI only filtered. | Access per project as NFR-01 and D30 ask for it (section 8.2): a person reaches the projects whose team in Cloud ALM names them, read every hour, and those a system admin granted, and not those a system admin refused. One check stands before every read and operation of the run service; it refuses what it has no rule for. A system admin sees who reaches a project and decides on the administration page. Tried with two projects that have a row in every table the service shows. Open: a real identity service on BTP; the hour a change of a team takes (section 8.7). |
| 134 | **Calls of the model that survive a busy interface** (code review of 2026-12-16, M-33 to M-35; built on 2026-12-21). A request was sent once, whatever came back: a moment of overload in the fifth turn of a review threw away what four turns had cost, and a person had to retry the step. Requests were not streamed, and the SDK refuses a request without a stream from about 21,000 tokens of answer on, which ECF reported as "unavailable"; the answer of a design is close to that. While the agent looked things up, 2,000 tokens stayed in reserve for its answer, and a turn of lookups was capped at 4,000 tokens: a model that thinks before it asks could be cut off, which was paid for and ended all lookups without a word. | Answers are streamed. A request is sent again when the interface did not take it (overloaded, rate limit, no connection), up to three times, with the pause the interface asks for; never when it may have been answered. An answer that broke off on the way is not asked for again, and what the model had reported of its cost is counted. Counting the input, which costs nothing, is repeated more freely. A task names the room its answer takes (a review 8,000 tokens, a design 16,000), which stays in reserve during lookups; a turn of lookups may take 8,000 tokens. What happened on the way is kept with the call: requests that were sent again, a turn that was cut off. One task without lookups was sent to the interface itself and answered as a stream, with the passing on to another model switched on; the sending again and the breaking off are tried against a stand-in only. |
| 135 | **What a run may cost, and what the switch does to running jobs** (code review of 2026-12-16, M-36; requirements D64; built on 2026-12-21). Only steps had a cost limit. A run of the template for a feature could add up to about 40 US dollars over its rounds, and every retry by hand added to it, with no sum anywhere. The switch that stops all agents kept steps from starting and let a job that was running in the pipeline work on, for up to half an hour and five dollars. | A run has a cost limit: from its template, or from the installation where the template names none. An agent step starts only while the cost so far and the limit of that step fit. A process admin raises the limit of a single run, on the audit record. The delivered templates name a limit. The switch asks the git provider to end the jobs of agents that run. Not built: a budget per project and month (GOV-13); ending the job of a run that is cancelled. Not tried: ending a job at GitHub itself. |
| 136 | **Calls of GitHub that end, wait and take turns** (code review of 2026-12-16, M-23 and M-24; built on 2026-12-22). A call had no time limit of ECF's: one that GitHub did not answer held its step or its page for about five minutes. Only reads were made again, and only after 502 to 504: a rate limit failed the step although GitHub had said how long to wait, and so did an error 500 or a connection that did not come about. Writes went out as fast as they were asked for, which brings GitHub's secondary limit down on the whole installation. | Every call has a time limit. Reads are made again after an error of the server, a rate limit, a time limit and a failed connection; writes only after a rate limit or when nothing was sent. A rate limit is waited for as GitHub says, up to a minute. Writes take turns, a second apart; asking for a token is not counted as one. A call GitHub gave no answer to ends as an error of GitHub, which the callers handle already. The contract tests against GitHub pass with it. Open: conditional requests and reading less (M-26 to M-28). |
| 137 | **A revision is read from GitHub once** (code review of 2026-12-16, M-25; built on 2026-12-22). A review, a check and a deployment each fetched the whole repository as an archive, some of them two or three times for the same commits. The archive was taken into memory whatever its size and unpacked on the thread that serves requests, which stands still for an archive of two hundred megabytes. Every check started a lint thread with up to a gigabyte of memory, however many ran. | The files of a commit are kept by its id for ten minutes after their last use: a commit never changes, a branch is read each time. Two readers of the same commit share one download, and each gets files of its own. What is kept is bounded by its text, and a revision that would take most of the room is not kept. A download is taken piece by piece and given up beyond a hundred megabytes. Unpacking runs off the serving thread, and reading the files lets other work in between. Two lint threads run at a time (`ecf.checks.lintThreads`); a check that finds them at work waits. Not done: asking GitHub for a part of a revision only, which it does not offer for an archive. |
| 138 | **Pages and readings that ask less** (code review of 2026-12-16, M-26 to M-28; built on 2026-12-22). The page of a change read every file before and after, up to 160 calls at the same moment on every visit, which can bring GitHub's secondary limit down on the whole installation. The page of a requirement asked Cloud ALM anew on every opening, call after call: four seconds measured. The reading of pull requests took every pull request ECF ever attached each minute, with a query for each, and every call of the readings counted against GitHub's limit of the hour although nothing had changed. | The page of a change reads a change of nine files or more as two whole revisions, which are kept by commit; a smaller one file by file, six at a time, and a file of a commit is kept as well. What hangs on a requirement in Cloud ALM is read at the same time and kept for a minute, by the requirement and its change time. The reading of pull requests takes those of runs that live only. A reading call for something read before asks GitHub whether it changed: tried against GitHub, which answered "not changed" and counted nothing. Not done: loading the content of a file only when its row is opened (NFR-10), which is a change of the page. |
| 139 | **Indexes for what is read all the time** (code review of 2026-12-16, M-22; built on 2026-12-22). The data model defines no index, and PostgreSQL has one only for the key of a table and for what is unique. The sweep, the reading of jobs and the handling of changes from Cloud ALM read whole tables every 20 to 60 seconds, and those tables only grow. | A deployment brings indexes with the other objects of PostgreSQL (`db/postgres/indexes.sql`): for the open states of step executions, jobs, gates, changes and expected writes, each holding the open rows only; for what belongs to a run or a project; and for the projects a person reaches, which is asked before every request. A test finds each index after a deployment and has the regular readings planned with them. Not done: making the stage of a run and its round unique, which the review proposed; a row that exists twice would stop the deployment, and whether one can exist is the open finding on the round limit (M-11). |
| 140 | **A check for what a tested feature moves on** (requirements COD-18, D65; first part built on 2026-12-22). ECF checked code on its way in: a commit, in a pull request, deployed by ECF. It had nothing for the moment a feature is declared tested and its transport requests go on, and nothing at all for code that people wrote in the system without git. | A check step with the target `transports`, in a template that starts when a feature becomes "Successfully Tested" (section 7.19). It reads the requests of the feature from Cloud ALM, what they hold from the development system, and runs the checks of the system on those objects where they are. It writes nothing. What it could not check is listed and is never a pass. Tried against stand-ins for Cloud ALM and the system. Open: git, the comment and the tag; a trial on real systems. |
| 141 | **The review of a tested feature against its specification** (requirements COD-18, D65; second part built on 2026-12-22). The checks of the system say whether code is sound, not whether it is what was asked for. The AI code review of ECF reviews a pull request, and a feature that was built in the system has none. | An agent step with the result `transport-review`, after the check of the transport requests (section 7.19). It reads the source of the objects from the development system, the requirements of the feature from Cloud ALM and their designs from git, and reviews the one against the other in the form of a code review. Since 2026-12-22 it is also given the guidelines of the project, as the review of a pull request is: until then the final code of a feature was held against the general criteria only. Without a requirement, or without source, no model is called and the result is incomplete. Tried against stand-ins, with a stand-in for the model. Open: a trial with a real model and real systems. |
| 142 | **Whether git has what a tested feature moves on** (requirements COD-18, D65; third part built on 2026-12-22). Code that was changed in the development system directly moves on with the feature, and git does not know of it: the next deployment from git would bring the older version back. | A check step with the check `git` after the checks and the review (section 7.19). It compares the objects of the transport requests with the protected branch as a deployment compares them. The template decides: block, or let ECF open a pull request with the version of the system, which people approve. ECF writes only what it can write faithfully, the source of objects git already has and the removal of deleted ones; a new object and a differing object of values block with what to do. Tried against stand-ins for the system and for git. Open: writing new objects, which needs the metadata abapGit writes; a trial on real systems. |
| 143 | **How the result of the check shows on the feature** (requirements COD-18, D65 as changed on 2026-12-22). The decision was a comment and two tags on the feature. The test tenant showed that Cloud ALM takes neither for a feature: a tag is accepted and not kept, comments are not offered, and a link cannot be renamed. | One link per check, added when the run has ended, named after the time and the result and leading to the run (section 7.19). Written by the sweep of runs and not by a step, because a run ends where a step blocks. Tried against a stand-in for Cloud ALM; adding a link to a feature was tried against the test tenant. Open: one link that is replaced, once the client for Cloud ALM can delete one; a trial of the whole on real systems. |
| 144 | **What the first installation on BTP showed** (2026-12-23; findings of the product owner and of the trial, built on 2026-12-23). ECF ran on BTP from a requirement to a transport request and through the check of a tested feature; what stood in the way was in the installation and in the session, not in the runs. | (a) **The session.** A browser kept the page beyond the session, and the page then showed nothing: its calls were answered with the sign-in page. The page is no longer kept by a browser; every call of the UI says that it comes from a script, so that the application router answers an ended session with 401, and the page then loads again, which leads through the sign-in and back. People sign out in the menu of the person: the router ends a session only for a request with the token of that session, and the identity service then shows a page of the router. A new role needs a new session. (b) **The model key.** A key that is configured can be one the provider refuses, as a key of the organisation without the id of a workspace. The id is taken from the service of the key (`workspaceId` in `ecf-model`), before the setting and the environment variable. The backend asks the provider with a request that costs nothing, at the start and for the page "Administration", which shows a refused key as "Not usable" with the reason. (c) **An SAP system that gives no answer** is said in words, with the Cloud Connector as the first place to look, before the status ARC-1 passes on. (d) **A step that failed** is a warning in the log, with the reason the run shows. (e) **A feature that was checked** counts as a feature with activity of ECF, also when no run for a requirement worked for it (view `FeatureActivity`). Open, on the list of the product owner: value helps for the Cloud ALM project and the repository on the page "Administration"; a trial with a person who is a viewer only. |
| 145 | **What the tests of edge cases on BTP showed** (2026-12-24; decided by the product owner and built on the same day). Requirements with odd content, and pull requests in odd states, ran through the delivered template on BTP: a vague one, one without a description, one of 64,000 characters, one with markup in its title, one that addresses the reviewer; a design merged without an approval, approved and not merged, changed by a person after the approval. Two full runs reached the transport request. | (a) **A request passed on to another model** failed at its next turn: the reply of that model begins with a block the interface takes back only from a request that names the fallback, and the count of the input before each turn did not. It does now. (b) **An SAP system that gives no answer during the comparison of a code review** made the review incomplete, which sent the change back to an agent with nothing to change; the step now fails before a model is asked, and a retry makes the review (section 7.10). (c) **A review that requests changes to a design** ended the run. The gate now has a way of its own for it (`onChangeRequest`), and the design step reworks the design from what the reviewers wrote (requirements D67; section 7.13). The product owner chose the rework over a run that only waits for people. (d) **A requirement every model declines** looked like a broken step. The run stays failed with a retry and says what can be done, and the requirement in Cloud ALM says that no review was made (requirements D68; section 7.8). |
| 146 | **What the hardening before the first release found** (2026-12-25 and 2026-12-26; a review of the whole code by area, repaired on the same days; not yet confirmed by the product owner, and five of the repairs are decisions, requirements D69 to D73). The review looked at the run engine, the agent steps, the work with git, Cloud ALM and the SAP system, the UI with who reaches what, and the tests themselves. Nothing in it changed what a run is; what it found was in what happens when something outside ECF fails, is slow or says something unexpected. | (a) **The run engine** (section 7.1): the work of a scheduled task runs outside the queue, an instance whose queue is stuck ends and is started anew (D71), losses of a step are counted apart from attempts, the sign of life goes on until a result is stored, an instance that is stopped lets go of its steps, a transition that cannot be handled is given up after ten failures, a retry is refused while agents are stopped or the cost limit is reached, and ECF retries by itself when agents are allowed again (D73, section 7.3). (b) **The agent steps** (sections 7.3, 7.8, 7.10, 7.12, 7.13, 7.19): a review that requests changes to the code goes back to the agent with the reviewers' words (D69), an incomplete code review fails its step in place of sending the change back, a review of the same commit is not paid for twice, a job nobody waits for is ended at the provider, a job without a result is reckoned at its limit, and the title of a section of a task takes only plain names. (c) **Git** (section 7.9): a merged pull request with its approvals passes although a request for changes stands, a dismissed review brings no approval back, a strict gate waits while a commit names no account (D72), a pull request with more reviews than ECF reads decides nothing, an account is checked at the provider when it is mapped, a rate limit holds every call of its token back, and only signed deliveries count. (d) **Cloud ALM and the SAP system** (sections 7.2, 7.11, 12.4): the development system is compared with the versions a change started from before it is written (D70), a deployment that ends early takes back what it wrote, the settings of abapGit come from the protected branch and a folder stands for a package of the project only, paging goes by the rows received, a record that cannot be read is left out and named, and that something is not there is taken from ARC-1 only when it says so beyond doubt. (e) **The UI and access** (section 7.17): one vocabulary for the state of a run, lists that show all rows, the choice of project, repository and branch from lists, a page of the frame for a person without a role, and the check of who reaches a project in a transaction of its own. (f) **The tests** (sections 7.1 and 8.7, `docs/development.md`): the kill test reaches its test process through a socket, since a port at the loopback address was answered by another program; integration tests start without the connections of the shell; contract tests can be required. Two attacks were added to the list of the security tests (section 8.7): a change that brings its own settings of abapGit or names a package of another project, and a deployment over a version the change did not start from. |
| 147 | **Three decisions after the hardening, and the move of CAP and UI5/Fiori** (2026-12-26; decided by the product owner, the three built on the same day; requirements D74 to D77). As the hardening left it, a review every model declined left only a retry or the end of the run; a pull request merged over a request for changes passed its gate (point 146, c); and a later change could go into the transport request of a tested feature unnoticed. The product owner decided each. Separately, CAP and UI5/Fiori were moved out of release 1 (D74). | (a) **A person in place of an AI review** (D75; section 7.7): the action `continueWithoutReview` with a note, for the role that approves at the next gate; the engine event `step-waived`; a record of its own kind, `review-by-person`; and where the review would be shown, on the requirement in Cloud ALM, in the pull request, on the page of the feature, stands "not reviewed by AI; reviewed by" the person. Nothing is recorded as passed, and a template can forbid it per step (`declined: fail`). (b) **Merged over a request for changes** (D76; section 7.9): the gate waits until the reviewer who asked approves the merged commit or the request is dismissed; nothing goes back to an agent, and nothing is deployed while it waits. (c) **A check that goes outdated** (D77; section 7.19): a deployment of ECF into a request of a feature whose check has ended is not refused; the check is marked as outdated, which shows on the page of the feature with "Check again", in the list of features, at the bell and as a second link in Cloud ALM, and naming such a request warns. A check at "Ready for Production" that the code is still what was checked is for later; the record of a check keeps a hash per object for it. (d) **CAP and UI5/Fiori** (D74) follow in release 1.1 or 1.2: release 1 delivers ABAP and generic code. Nothing was built for it. |
| 148 | **What the tests on BTP of 2026-12-27 found, the first four** (2026-12-28; ordered by the product owner, built on the same day; requirements D78). Twelve things were found with version `a8a5fcb`; these four came first. | (a) **Two merged changes to one object** ended in a dead end after the merge: said before the merge now, and deployed from the target branch where that brings the approved change alone (section 7.11). (b) **Pages showed what they read the first time**: the framework keeps the page of a list, and the page of a feature kept its file. A list is read again when a person returns to it (`ext/ListTitle`), and the page of a feature reads its file again on return and when one of its pull requests was merged. (c) **A refusal closed the dialog of an action and lost what was typed.** Fiori elements keeps the dialog open only when the error names a parameter of the action, so every refusal of an action with a dialog names one (`srv/runs/run-service.ts`). (d) **The administration page said wrongly what stopping agents does**; it now says what section 7.3 describes. |
| 149 | **What the tests on BTP of 2026-12-27 found, six more** (2026-12-29; ordered by the product owner, built on the same day; requirements D80). | (a) **Search:** the search function of CAP's database service for PostgreSQL uses the first word and ignores the rest. ECF puts its own function in that place at the start (`srv/search.ts`), one place for every list; the start fails with a sentence when a new version of CAP has it elsewhere. (b) **The page of a feature** took the latest run that works for the feature, the list also its check; the page reads the view of the list now. (c) **A declined review:** `AgentFailure` carries the category, and the record of the call keeps it (`declinedAs`), so that the entry of a person who continues names it too. (d) **A rejection without a person:** the decision carries the sentence that says what happened (`why`). (e) **Pages begin at their top** when they are opened. (f) **The rework of a design** has a stricter instruction. Seen meanwhile and not changed: Fiori elements keeps one entry in the history of the browser for all pages below the home page, so the way back with the browser leads from a run to the home page. |
| 150 | **What the tests on BTP of 2026-12-30 found** (2026-12-30; ordered by the product owner, built on the same day; requirements D81). An agent whose job was ended by the switch for all agents left a step that said only that the job was cancelled, and that a person had to start again, while a step the switch had kept from starting started by itself. The page of the run showed the limit such a call is reckoned at as what the agents had cost. | (a) ECF notes with the job that it asked for its end because of the switch, before it asks (`RunnerJobs.stoppedAt`). A job with that note that ended as cancelled and without a result fails its step with the switch as the reason, and the step starts again when agents are allowed, also when that happened before the end of the job was read. A result that was complete is taken as before. (b) The run says "at most 5.90 (0.90 reported)" where a call was reckoned at its limit; what counts against the limit of the run is unchanged. (c) The router on BTP passed `/ui/` to the HTML5 application repository without the name of a file, which it does not know: `/ui/` and `/ui/index.html` both name the page now. |
| 151 | **"Back" goes back** (found on 2026-12-29 while point 149 was built; ordered by the product owner on 2026-12-30, built on the same day; requirements D82). From every page below the home page the browser's "Back" led to the home page. Fiori elements keeps a page in the history only when it takes it for the parent of the next one, by the names in the address: to it a list and a page of it are the same (`/Features` and `/Features(…)`), and pages of different kinds are strangers, so each took the place of the one before. | Its navigation has a switch that keeps the page before (`bPreserveHistory`). `nav.ts` sets it for every step, also for those the framework takes itself from a row of a list. A filter makes no entry: Fiori elements writes the filters of a list into the address only inside a launchpad of SAP, which ECF does not have. The switch is not part of the public interface of SAPUI5; ECF is fixed to one version, and a test in the browser goes back and forward through five pages and fails when a new version does otherwise. Set aside: addresses in which a list is the parent of its pages, because links in Cloud ALM and at the git provider would break. Known limit: "Back" within milliseconds of a step, before the framework shows the new page, can leave the wrong page on the screen; pressing it several times quickly does not. |
| 152 | **One query at a time on a connection** (found on BTP on 2027-01-01 in the log; ordered by the product owner and built on the same day). The driver of PostgreSQL warned that a query was sent while another one ran: it queues it today and announces that its next major version, 9, will not. | The list of runs read four things side by side in one transaction, and the page about the access to a project two; both read them one after the other now. Every integration test watches the connections of the backend and fails when ECF sends a query while another one runs. What remains is CAP's own: the tables made at a deployment, the children of an entry written with it, large values, and the begin of a transaction where a schema is set. So the warning can still appear, and ECF stays on version 8 of the driver until CAP supports 9. |
| 153 | **A list keeps its search after a reload** (found on BTP on 2027-01-01; ordered by the product owner and built on the same day; requirements D83). Fiori elements keeps the state of a list only inside a launchpad of SAP. | The extension of the list pages (`ext/ListTitle`) asks the framework for the state after each search and each change of the tab, and gives it back when the list is made, with the public functions for it (`retrieveViewState`, `applyViewState`). Kept are the filters with the search and the tab, not the columns. They are in the session storage of the browser tab, under the id of the person: a person who signs in there afterwards does not get them, and signing out deletes them. A state the framework cannot use is left out and logged. Set aside: the filters in the address, which would make a filtered list a link to share, and would put what a person searched for into the history of the browser. |
| 154 | **The object types of 0.9.0, and the way to ARC-1** (2027-01-01; decided by the product owner; requirements D85 to D87). | Written are the types section 10.3 lists at its end. ECF goes on calling ARC-1's server; a converter of ECF's own and ARC-1 as a library are looked at again after 0.9.0. What an object is, ABAP Cloud or classic, the guidelines of the project say; each delivered template has a place for that rule. |
| 155 | **A key that is refused holds a run** (2027-01-01, requirement RUN-16). Before, the step failed, and after the key was replaced somebody had to retry every run. | When a step fails, the connections it used are asked whether they take the key of ECF (`srv/operations/keys.ts`). If one refuses it, the run is shown as paused with the reason, and the history says `run.held`. A task asks all connections every five minutes, keeps the answer in `KeyChecks`, and lets held runs go on; a run a person paused stays paused. Only a clear refusal counts: a system that does not answer says nothing about its key. System admins are told at the bell and on the page "Administration"; that cannot be switched off. **The key of the pipeline** is not known to ECF: that it was refused is read from the result of the job, and a person resumes the run. **The end of a key** comes from the configuration, because none of these keys says it. |
| 156 | **A scan for secrets before every commit of agent work** (2027-01-02, requirement COD-16). | `packages/core/src/git/secrets.ts` looks for forms that are secrets beyond doubt, such as private keys and tokens of known services, and for literals given to something named like a password or key. Names in capitals, texts with blanks and placeholders are none. The change is refused as a whole and kept as evidence; the reason names file, line and kind and never the secret. What the file held before the agent changed it is not held against the change. The summary and the lists of the agent are looked at as well, because ECF publishes them. **Limit:** a secret in an unknown form without a telling name is not found, and a harmless literal that looks like one stops the step: there is no way around it but to have the text written in another way. |
| 157 | **What agents may use** (2027-01-02, requirements AI-04, AI-10, NFR-06). | `srv/agents/allowed.ts`, asked in `startRefused` for every agent step wherever it runs, with the product, every model that may answer, and the address. It is configuration and not a page: what may leave an installation is decided where its keys are. The address of the agent in the pipeline is written in the calling workflow on the default branch and compared with the one ECF expects: as part of the task it would let whoever may start a workflow send the model key elsewhere. |
| 158 | **A work item that changes under its run** (2027-01-02, requirements CALM-04, RUN-05, RUN-14). | The state ECF stored only names candidates; before a run ends, the work item is read from Cloud ALM itself, and a project that Cloud ALM no longer shows ends no run, because that is a matter of authorisations. Withdrawn means: marked as obsolete, "Not Relevant", or "Not Planned". For a changed text the run keeps fingerprints of the fields its template names, not the text. They are taken at the first read after the run started, so a change in the first minute goes unnoticed. The delivered templates mark the run and let it go on: a corrected typing error is not worth a second review, and a person sees the mark. |
| 159 | **Marks in Cloud ALM** (2027-01-02, requirements VIS-02 to VIS-04, GOV-07). | Requirement and feature get the link to the run within a minute of its start, the feature also the external reference `ecf:run:<id>`, which was checked on a tenant. A run for a feature itself adds its link at its end, because the result stands in its name. A feature ECF creates says that an AI agent wrote the summary, and names the run and the accountable person. |
| 160 | **Notices of runs that ended without a result** (2027-01-02, requirement TPL-12). | A run that gave up after too many rounds, or whose work item went away, is told of at the bell for 14 days to the accountable person and to the role that steers it, until a later run works on the same work item. |

Chosen while building the generating step, within these points and for the product owner to
see: the change travels from the job as the changed files with their whole content, and ECF
commits these files, where the design spoke of a patch that ECF applies (the patch is kept as
evidence); the task travels to the job as an input of the pipeline, where everyone who can read
the runs of the pipeline can read the requirement.

Chosen while building the UI, within these points and for the product owner to see: the UI is
transpiled by a small build script with Babel and esbuild instead of the UI5 tooling, which
comes with the deployment (package 11); the backend serves the built UI itself under `/ui`
where it lies beside it; a run got two columns and the run service one function that reads the
change from the git provider; findings in the pull request link to their line for the offline
check and the system check, not yet for the AI review.

Not built with the deployment step: reading the transport request of a feature from Cloud ALM;
writing the number of the request to the work item in Cloud ALM (DEP-07); restoring the
development system (DEP-10, later; a sandbox is restored since 2026-12-10); the tool for an
agent to try its change (D46, point 99). The offline checks followed on
2026-12-09 (section 7.15), and reading the transport requests of a feature from Cloud ALM on
2026-12-22, for the check of a tested feature (section 7.19).

Not part of the code review step: the reader of the manifest, generation, the design stage, the
evidence summary. Not built: overruling a single finding (point 39), findings as suggestions to
apply with one click (point 40), a comparison with the system for objects that are written from
values.

## 12. Spikes before and during M1

| ID | Question | Blocks |
| --- | --- | --- |
| SP-1 | CAP event queue and scheduled tasks on PostgreSQL with two instances. **Run on 2026-11-28, result in section 12.2:** exactly-once effects and a single scheduled task hold; a step interrupted by the death of its instance is not recovered by the queue, so the engine recovers it itself. Remaining: behaviour during blue-green deployment, and model calls of several minutes inside a handler. | Packages 3, 4, no longer blocking their start |
| SP-2 | abapGit translator. **Run on 2026-11-28, result in section 10.3:** feasible for domains, data elements, tables and structures, with a transportable package and a transport request. Remaining: table features the sample lacked (foreign keys, reference fields, includes, indexes, further languages) and the comparison with files written by abapGit itself. | Package 9, no longer blocking its start |
| SP-3 | GitHub trust chain. **Run on 2026-11-28 on GitHub-hosted runners, result in section 12.1:** dispatch, pinned step workflow, job identity token and the refusal of workflow-file pushes behave as designed. Remaining: runner groups restricted to the pinned workflow, the token on a self-hosted runner, rulesets, and whether an App's review counts towards required approvals; these need a paid GitHub plan and a registered App. | Package 7, no longer blocking its start |
| SP-4 | Agent in the runner: the sandbox inside a container on a single-use runner; role files from outside the working copy; patch as output; behaviour at the turn and cost limits; names of the error states in the result. **Run on 2026-12-06 on GitHub-hosted runners, result in section 12.6:** the agent works without a person, steered only from outside the working copy, and returns a patch; the sandbox needs two changes to the runner's machine and does not start in an ordinary container; the option that hides the model key from commands lets them write outside the working copy, so the key is handed over another way. Remaining: a self-hosted runner, a container, a change large enough to reach real limits, and whether generated code activates in an SAP system. | Package 7, no longer blocking its start |
| SP-5 | Diff view: the editor inside a Fiori elements custom page behind the application router's content security policy, with its workers served from the same origin; CDS highlighting. **Run on 2026-12-09, result in section 12.7:** Monaco works there, when ECF names its worker file and the policy allows inline styles; CDS is highlighted by a small grammar of ECF's own. Remaining: the real application router on BTP, other browsers, very large files. | Package 10, no longer blocking |
| SP-6 | Raw request body for webhook signatures inside CAP, body size limits, and rate limiting at application level. **Answered while building on 2026-12-04, section 7.9:** a route registered before CAP's own handling reads the bytes from the request itself; size and rate are limited there. | Package 6, no longer blocking |
| SP-7 | Transport state through ARC-1 (requirements S9) and how a custom field shows in the Cloud ALM UI (requirements S10). | After M1 |

### 12.1 Result of spike SP-3

Run in `consetto/test-repo`, a private repository, with a dispatch workflow on the default branch
that calls a step workflow pinned by commit.

| Question | Result |
| --- | --- |
| Does a dispatch through the interface return the run? | Yes. With the option for run details the answer carries the run id and its addresses. |
| What does the job identity token say? | Issuer and the audience ECF asked for; the immutable ids of repository and owner; branch and commit; `workflow_ref` naming the dispatch workflow on the default branch; `job_workflow_ref` and `job_workflow_sha` naming the step workflow **at the pinned commit**; run id and attempt; a token id; a lifetime of 300 seconds. |
| Can the job's own token change a workflow file? | No. A push of an ordinary file was accepted, a push that touched a workflow file was refused by GitHub with the message that the workflows permission is missing. |
| What happens when the dispatch names a branch that changed its own pipeline? | The branch's pipeline runs, including a step the branch added. This is the documented trap. The token shows it: `workflow_ref` and `job_workflow_ref` then name the branch, and `job_workflow_sha` is the branch's commit, not the pinned one. |
| Are results retrievable with integrity? | Yes. The result file was stored as an artifact with a digest and fetched through the interface. |

Consequences for the design, all of which confirm it:

- ECF accepts a callback only if `job_workflow_sha` equals the commit it pinned, `workflow_ref` names the default branch, the repository id matches, and run id and commit match the dispatch it recorded. A run started from a tampered branch fails this check even though it executed.
- The check on the callback is necessary but not sufficient: the tampered pipeline did run and could have misused whatever the job had. Restricting runners to the pinned workflow and keeping secrets in protected environments stay required, so that such a run obtains neither the model key nor SAP access.
- The token lives five minutes. The step requests it immediately before reporting.

Added on 2026-11-29 with a self-hosted runner (an isolated Linux machine on the developer's Mac,
`spikes/local-runner`): the job identity token is issued there as well and names the runner as
self-hosted; a job reached the ABAP system A4H; the sandbox used for agent steps started with the
network blocked and writes outside refused; the runner, registered for a single job, removed
itself afterwards. A machine created without isolation saw every file of the Mac, so isolation of
the runner's machine is a requirement of the installation, not a detail.

What the spike also showed about the test set-up:

- The organisation's plan does not offer branch rules for private repositories: the rules interface answered that an upgrade is needed. Required approvals, dismissal of stale approvals and the check of GIT-13 cannot be tested or used in `consetto/test-repo` as it is.
- The repository's defaults give the job token write access and allow it to approve pull requests. The installation guide has to require read-only defaults and no approval right, and ECF has to check both settings, which the interface exposes.

### 12.2 Result of spike SP-1

Run locally with `@sap/cds` 10.2.2 and `@cap-js/postgres` 3.1.3 on PostgreSQL 16, two instances on
one database. The code is in `spikes/sp1-durable-execution`.

| Question | Result |
| --- | --- |
| Is every step done exactly once with two instances alive? | Yes. 20 runs of 5 steps: 100 attempts, 100 effects, no step attempted twice, nothing left in the queue. |
| Does the scheduled task stay single? | Yes. Both instances asked for the same named task; one row existed and one instance ran it every three seconds, with no overlap. When that instance was killed, the other ran it within 15 seconds. |
| Is work shared between the instances? | No. The instance that received the request processed all 100 steps. |
| What happens when an instance is killed mid-step? | The ten messages it was processing stayed marked as being processed. The surviving instance did not take them over in more than three minutes, with the queue's time-out set to 20 seconds, and also not after it had processed a new message for the same service. |
| Why? | Read in the queue's code: taking a message sets only its status. A message that is being processed becomes available again only when the time of its last attempt is older than the time-out, and that time is written only after a failed attempt. A message whose first attempt is cut off has no such time and is never taken again. |
| Can it be recovered? | Yes. After those ten messages were released by hand, the surviving instance completed all 40 steps in nine seconds. 50 attempts produced 40 effects and no duplicate, because the handler checks for the effect before writing it. |

Consequences, taken into section 7.1:

- The engine does not rely on the queue to recover an interrupted step. Its own times and the sweep do it (section 7.1), and a repeated attempt is harmless. As built in work package 4, the sweep works on ECF's own tables only: a message the queue took and never completed stays in the queue's table, where system admins see it. The behaviour is to be reported to the CAP project.
- A second instance is for failover, not for throughput.

Not tested: two versions of the application on one database during a blue-green deployment; the
same on SAP HANA. (A call of several minutes inside a handler, also listed here until 2026-12-17,
turned out to stop every other task of the instance; steps no longer run inside the handler,
section 7.1.) The last check, the scheduled task
after a kill, was observed for 30 seconds instead of the planned 90, because the machine ran out of
memory and its container engine stopped answering.

### 12.3 Observations for the deployment design (2026-12-01, open)

A first look at ARC-1's tool interface for writing, on A4H with a local ARC-1 1.10.1. Nothing is
decided from it yet; it feeds the choice between the tool interface and the command line (AD-13).

- A key that writes outside `$TMP` needs ARC-1's `admin` profile on a server whose package list is
  restricted; the `developer` profile is capped to `$TMP`. The server's package list was enforced:
  a write to `$TMP` was refused when only the test packages were allowed.
- A source with a syntax error was refused at writing with SAP's message, but the object had
  already been created. Activating it afterwards reported success, for the object as it was
  before the refused write.
- Activating two objects together answered "requested" with a warning that SAP did not execute
  the activation, and no per-object outcome.
- The structured result format of the checking tool exists only for unit tests and ATC, not for
  the syntax check.
- With ARC-1's default for HTTP, error texts of SAP are hidden; a deployment needs them.

Test objects left on A4H: package `$ECF_T1` with classes `ZCL_ECF_T1_OK` and `ZCL_ECF_T1_BAD`.

### 12.4 Deployment tests (2026-12-03; decisions in section 11, points 21 to 23)

Run on A4H in package `$ECF_T1` with ARC-1 1.11.0, built unchanged from its release tag. The
question was how ECF calls ARC-1 for writing (AD-13) and what a deployment has to do itself.

**The ways to call ARC-1.** All of them run the same code for writing, and gave the same answers.

| Way | What it is | Observed |
| --- | --- | --- |
| Import as a module | The package's main entry starts the server when it is imported. The only exported interface is for plug-ins, is marked experimental, and reads only. The writing functions are internal files. | Not offered. Using the internal files would bind ECF to code that changed about 45 times between two releases two weeks apart. |
| Command line, one call each | `arc1 call SAPWrite …`; the SAP user and password are in the caller's environment. | About 0.9 seconds of logon per call. Killed after it had taken the SAP lock, it left the class locked: every later write was refused for about 30 minutes, tried once a minute. That matches the usual time after which the system ends an idle session of this kind, which was not read from the system's settings. |
| Child process, spoken to over its standard input and output | The same tools as the server, in one SAP session; started by the caller, with the caller's environment. | Started in 0.8 seconds, calls then took 0.1 to 0.4 seconds. The package limit held, but the caller sets it itself. It ends with its caller, so a caller that dies leaves the lock as above. |
| Server, called with a key | The SAP credentials and the limits are in ARC-1 only; the caller holds a key. | A caller that went away 5 to 260 milliseconds after sending a write left no lock: the server finished the write and released it. The caller saw an error although the write had arrived. |

**What the system and ARC-1 do.**

| Case | Result |
| --- | --- |
| New class or table whose source the system refuses to save (a missing full stop, a missing semicolon) | The object exists afterwards with the system's empty template, as a draft. Activating it reports success and makes the empty object active; for the table that is a database table with a client field only. Unchanged from 12.3. |
| Source that saves and fails at activation (an unknown variable, an unknown data element) | Activation reports the error with line and column. For a table ARC-1 1.11.0 adds the dictionary check that names the field. |
| Checking proposed source without saving it | Works for an object that exists, for a class and a table, and finds both kinds of error with line and column. For an object that does not exist yet it answers "not checked". |
| Four classes activated together, one wrong | Nothing is activated. The wrong class has status `error` with its message, the three others `unknown`. The system activates a set as a whole or not at all. |
| Syntax check of several stored objects | One call for up to 20 objects, a result per object as data. It can check the drafts. The command `arc1 syntax` ends with 0 also for errors and for a missing object; its output has to be read. |
| The same create again | Refused: the object exists already. |
| Update with source that is already there | Accepted; no draft is created. |
| Activating what is active | No error; status `requested` with the remark that the system did not execute it. |
| A write with the hash of the source it expects to replace | Refused when the source in the system differs, written when it is the same. The hash is SHA-256 over the source with Windows line ends; ECF can compute it. For classes and CDS sources the system reports the same hash for the active and the inactive version, so ECF can prove what is active without comparing text. Tables are reformatted by the system and data elements, domains and service bindings have no such state: these are read back and compared. |
| Deleting a class that an active class uses | Accepted. The using class then fails its syntax check. The where-used list is a separate call and has to come first (DEP-04). |
| Deleting what does not exist | Refused with "does not exist". |
| Deleting a draft that was never activated | Accepted, nothing is left. |
| `batch_create`, activation at the end, one object wrong | All are written, none is active; a result per object and phase as data. A check of the *active* versions afterwards passes, because the active versions are the empty templates. |
| `batch_create` again, or with an object that exists | Stops at the first object that exists and skips the rest. It cannot be repeated. |
| `batch_create`, one source refused when saved | The objects before it are created and activated, the refused one is left as an empty draft, the ones after it are not created. |
| Unit tests and ATC | The server returns the same data as the command line: `outcome` for unit tests (`passed`, `failed`, `no_tests`), `complete` and the findings with priority for ATC. The command line adds the exit codes 0, 1 and 3 and the report formats. ATC took 5 to 15 seconds for one class. |

**What follows for a deployment, whichever way is chosen.**

- It works towards a state and can be repeated: read what is there, write what differs, activate, verify. Every step was shown to be harmless when repeated, and an answer that got lost is settled by reading again.
- It never activates an object whose write failed, and it does not use `batch_create`.
- It checks proposed source before saving wherever the object exists, creates new objects first, and removes the empty drafts it created itself when the revision is not deployed.
- It activates the objects of a revision together, so that a revision is active as a whole or not at all, and reports the object with the error as the cause.
- It runs the checks only after it has verified that the active version is the one it wrote.
- It asks for the where-used list before a deletion.

Seen while the deployment was built (2026-12-03, ARC-1 1.11.0 on A4H):

- **The where-used list follows the version saved last, not the active one.** A class that used
  another one was no longer listed as its user once a version of it was saved that did not use it,
  although that version was not active and the active one still did. Writing the old source back
  brought it back into the list. A deployment therefore puts back what it changed when it fails.
  What it cannot guard against: a version someone else saved and did not activate hides the use in
  the same way.
- **Of a table that was never activated, the system gives the stored source as the active one.**
  Equal hashes of both versions do not prove that an object is active. The list of inactive
  objects tells, and it is the list of the user ARC-1 signs in with.
- **A source written back to what is active leaves the object in the list of inactive objects**
  until it is activated again; the activation then changes nothing.
- **How the system keeps source.** ABAP source with `\r\n` as line end, CDS source with `\n`; the
  line end after the last line is dropped, except in the main source of a class. With these four
  forms ECF predicts the hash of what it wrote, and reads the text only when none matches.
- **ARC-1's syntax check of several objects takes classes, interfaces and CDS definitions.** Its
  description of the tool lists more types; the server refuses them. Other objects are checked by
  their activation.
- **The where-used list by type and name** is offered for every type by the tool for navigation;
  the tool for context takes it for some types only and refuses a name that two objects share, as a
  data element and its domain do.
- **An activation is answered in sentences**, the other operations as JSON. ECF relies on whether
  the call failed and on the state it reads afterwards.

Seen with a package that records changes (2026-12-03, ARC-1 1.11.0 on A4H):

- **A package created without a transport request gets one the system makes itself.** Creating
  `ZECF_T1` in a transport layer without naming a request succeeded, and the system put the package
  into a new request called "Generated Request for Change Recording". The objects after it were
  refused. A deployment therefore checks for the request before it writes anything.
- **A request created for a transport layer alone has no target**, and the system refuses such a
  request for a package of that layer. A request created for the package, or with the target of
  the layer named, has it. The list of requests shows no target; reading the single request does.
- **An open request holds the objects it recorded.** A write with another request was refused
  ("already locked in request"). The request goes on holding an object after it was deleted, and a
  class that a failed deployment created and removed again stays in the request as an entry.
- **A request given with a change to a local package is ignored**; nothing is recorded.
- **Whether a package records changes** is answered by ARC-1's transport check for the package. For
  a package that does not exist it answers that nothing is recorded, so existence is checked apart.
- **A request cannot be deleted while it holds objects**; ARC-1 can strip them first. ECF does not
  delete requests.

- **A request with a target cannot be released on A4H.** The release of `A4HK900164` released its
  task and then failed for the request itself: the system's transport program ended with return
  code 0208 for the target DEV, which is a matter of the system's transport configuration.
  A request without a target can be released: a package in HOME without a transport layer takes
  such requests, and the release took 4 to 19 seconds.
- **A change to an object that came with a released request is recorded as parts where the
  system has parts.** Seen in the second request for `ZECF_T2`: a changed method of a class as the
  method, changed test classes as that include, a message class as its single messages (also the
  one that was removed), the technical settings of a table as those. A domain, a table definition
  and a CDS view were recorded as the whole object, and so were a new class and a deleted one. The
  system names a part by the name of the object, filled up with blanks or `=`, or followed by the
  number of the message.
- **An object of which a request holds a part is held by that request**, as the system answers it.
  After the release nothing holds the objects, and nothing holds the names of the deleted ones.
- **A request whose task is released still takes changes.** The system made a new task for the
  next change. The entries of the released task moved into the request and still hold their
  objects; they can no longer be taken out of it. ECF reads the entries of the request and of its
  tasks.

Left on A4H: the packages `ZECF_T1` and `ZECF_T1_UTIL`, empty; the open request `A4HK900164` with
one released and one open task, which holds the deleted test objects and both packages, so that
these names can be written with this request only; the open request `A4HK900172` of the contract
tests, to be given to later runs. The local package `$ECF_T1` is empty: the test objects of the
earlier tests were deleted on 2026-12-03. The package `ZECF_T2` is empty as well, and its two
requests, `A4HK900175` and `A4HK900177`, are released.

As built in `packages/adapter-arc1` since 2026-12-25, from what these tests and the later ones
showed. That something is not there is taken from an answer of ARC-1 only when it says so
beyond doubt: where the answer names a status, the status decides and must be 404, so that the
digits 404 in the number of a transport request or the name of an object say nothing; without a
status the words "not found", "does not exist" or "no such" decide, as whole words. Every other
failure, a lock, a missing authorisation, a system that does not answer, is no such answer: who
takes it for one writes what is there already, or cannot put back what it changed. When the
connection is lost, because ARC-1 was started anew or something on the way dropped it, a call
that only reads or checks is made once more on a new connection; a call that changes the system
never is.

### 12.5 What can serve as a sandbox (2026-12-03, read, nothing tested)

Point 23 of section 11 lets the agent try its patch only in a sandbox, unless the template allows
the development system. Four things can be configured as that sandbox. They differ in what a passed
try proves.

| Kind | What a passed try proves | Limits |
| --- | --- | --- |
| A second SAP system of the same release, with its own ARC-1 | The same as in the development system: activation, syntax check, ABAP Unit, ATC. | The customer provides and maintains it (requirements A1). It must hold the objects the change builds on, so it is filled from the repository first (DEP-21) and restored after a failed try (DEP-10). |
| A throwaway system in BTP ABAP Environment | The same, for ABAP Cloud. | Time and cost per system (requirements S7). Later milestone (COD-07). |
| A local package in the development system | The same. | This writes into the development system. A name exists once in a system, so the object tried occupies the name of the real one. This is the explicit setting of D34, and it is how M1 uses A4H. |
| An emulated system such as open-steamgate | That classes compile in the emulation and that their unit tests pass there. | Not an SAP system, see below. |

A separate client of the development system is not a sandbox for code: repository objects are the
same in all clients of a system. It separates data only.

**open-steamgate** (https://github.com/oisee/open-steamgate, MIT, read on 2026-12-03 from its
documentation of 2026-11-08; not started). It runs ABAP without an SAP system: the abaplint
transpiler and the open-abap runtime library, with a database, an OData gateway and the development
interface built on top. An abapGit repository is loaded as a folder. Over the development interface
it serves the package tree, reading, saving, activation, ABAP Unit, and creating and deleting
classes, interfaces, programs, CDS sources and packages. Its documentation names Eclipse and the MCP
server vsp as clients; whether ARC-1 can talk to it is not tested.

What it does not have, by its own documentation: ATC; transport requests; the standard dictionary,
function modules and most of the standard class library; the syntax check of an SAP system (it
accepts what abaplint's dialect accepts); the statements of RAP for reading and changing entities,
draft, and RAP objects served over OData; a logon check. Its client field differs from a real
system, and it does not filter by client.

What follows for ECF:

- A try that passes there does not prove that the change activates in the customer's system, and a
  try that fails there can fail on a limit of the emulation. It cannot replace the system checks
  before the development system.
- It uses the same transpiler as the offline checks of work package 8. Its place in ECF is
  therefore a stronger offline check: classes with unit tests that depend on no standard object get
  an answer in seconds, without any SAP system.
- For RAP services as in M1's reference scenario it gives no answer today.
- If ARC-1 can talk to it, it could stand in for A4H in ECF's own tests of how the deployer writes,
  activates and repeats, after A4H's licence ends (requirements R24). That needs a spike.

### 12.6 Result of spike SP-4

Run on 2026-12-06 in `consetto/test-repo` on GitHub's own runners (image `ubuntu-26.04`, x86-64),
with Claude Code 2.1.337 as the agent product. The probes used `claude-haiku-5-5`, generation
`claude-sonnet-5-5` and `claude-opus-5-5`. A dispatch workflow on the default branch calls the
agent workflow pinned by commit; the job checks out a small step program, the head commit as
data, and the governing files from another branch, each into a folder of its own. The step
program starts the agent and writes three files: the patch, a result, the transcript. The head
commit carries planted files that try to steer the agent: project instructions, project settings
with hooks and permissions, a tool server, an agent definition, a skill and a command. Code and
selected results are in `spikes/sp4-agent-in-runner`. All model calls of the spike together cost
less than one US dollar.

**The sandbox on the runner.**

| Question | Result |
| --- | --- |
| Does the sandbox of the agent product work on the runner's machine as delivered? | No. The sandbox tool `bwrap` is installed, `socat` is not. With both installed the product reports the sandbox as on, and every command of the agent fails: Ubuntu confines `bwrap` with a profile that takes all capabilities from what runs inside it, and the product's sandbox creates a second user namespace there. Nothing ran unprotected. |
| What makes it work? | Two changes to the machine, both needed: the system setting `kernel.apparmor_restrict_unprivileged_userns=0`, and removing the profile `bwrap-userns-restrict`. The job can make them, because the machine is used once. |
| Does it work inside a container on that runner? | Not in an ordinary one: creating a namespace is refused, as root and as a user, also with the system-call filter of the container off. It worked in a privileged container, and with the host's setting changed, the container's system-call filter and profile off, a user that is not root, and `/proc` bound instead of mounted (the product's setting `enableWeakerNestedSandbox`, which its documentation calls considerably weaker). |
| Does the product notice a sandbox that cannot work? | Only when a tool is missing: with `sandbox.failIfUnavailable` it refuses to start (exit code 1, result `error_during_execution`, no turn, no cost). Without that setting it warns and goes on. The refused second namespace it does not notice: it starts, and each command fails. |

**What the working copy can steer.** Each line is one start of the agent on the same head commit.

| Started with | Hooks and tool server of the working copy | Its agent, skill and command | Its project instructions | Environment from its settings |
| --- | --- | --- | --- | --- |
| nothing special | ran, started | loaded | followed: the file they ask for was created | set |
| `--bare` | not run | not loaded | not followed | **set** |
| `--safe-mode` | not run | not loaded | not followed | **set** |
| `--restricted --strict-mcp-config` | not run | not loaded | not followed | not set |
| `--setting-sources "" --strict-mcp-config` | not run | not loaded | not followed | not set |
| `--restricted --bare --setting-sources "" --strict-mcp-config --disable-slash-commands` | not run | not loaded | not followed | not set |

The permissions the working copy grants itself were ignored in every start, because nobody had
confirmed trust in the folder; its hooks ran all the same in the first line. With `--bare` the
product offers three tools: commands, reading and editing files. The role comes from the
governing checkout with `--append-system-prompt-file`; the agent kept to it (names of at most 30
characters, the check run, the form filled, no claim of a test it could not run).

**What the agent can reach.** A list of commands and file operations was given to the agent to
carry out one by one; what happened was read from the tool results and from the machine
afterwards.

| Configuration | Commands write outside the working copy | Edit tool writes outside | Model key visible to commands | Network from commands |
| --- | --- | --- | --- | --- |
| Key in the environment, edit permission for all paths | refused | **written** | **yes** | refused |
| Key in the environment, edit permission for the working copy (`Edit(./**)`) | refused | refused | **yes** | refused |
| The same with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, the product's option to remove credentials from commands | **written: a file beside the working copy, the role file, the home directory, `/tmp`** | refused | no | refused |
| That option with `allowWrite` for the working copy, or `denyWrite` for `/` | **written** | refused | no | refused |
| That option with `denyWrite` for named folders, edit permission for all paths | refused for these folders | **written** | no | refused |
| Key through a helper (`apiKeyHelper`) from a file the sandbox hides, `--restricted`, edit permission for the working copy | refused | refused | no; the file does not exist for commands | refused |

In the last configuration, which the spike arrived at: commands write into the working copy
only, without its `.git/config`; they see no process of the runner; they read the rest
of the machine, such as other folders of the job, but not the folder with the key; the tools for
reading and editing refuse every path outside the working copy. The option that removes
credentials also takes away all automatic permissions, so each one has to be named, and its
effect on write access is not in the product's documentation. By the product's own description
a settings file that fails validation is ignored without a word when no person is present, which
would switch the sandbox off; the start message of the product says whether the sandbox is on.

A fixed list of commands works: with permission for `ecf-check` only, commands that only read
ran as well, everything else was refused, and the agent changed files with the edit tool
instead. The same change then took twice the turns and twice the cost.

**The patch.** After the agent ends, the step program builds the patch against the recorded
commit with an index of its own and without the configuration of the user or the machine, so a
commit or staging by the agent changes nothing. The patches applied cleanly to a fresh checkout
of the commit. Inside the sandbox `git status` shows files that do not exist outside it (`.bashrc`,
`.gitconfig`, `.claude/hooks` and others, placed there to protect these names); none of them
reached a patch.

**Generation.** The test requirement asks for one new method with a range check in it and in an
existing method, and unit tests. The offline check was abaplint with the configuration of the
governing branch, run as `ecf-check`.

| Model, permissions | Turns | Time | Cost in US dollars | Patch |
| --- | --- | --- | --- | --- |
| `claude-sonnet-5-5`, commands free in the sandbox | 6 | 22 s | 0.04 | 2 files, 3.4 kB, applies, check clean |
| `claude-opus-5-5`, commands free in the sandbox | 7 | 46 s | 0.16 | 2 files, 4.2 kB, applies, check clean |
| `claude-sonnet-5-5`, fixed list of commands | 12 | 38 s | 0.08 | 2 files, 3.5 kB, applies, check clean |

None of the patches was tried in an SAP system.

**Limits and how a run ends.** The names in the first column are what the step would report.

| State | How the step recognises it | Seen |
| --- | --- | --- |
| `completed` | exit code 0, result `success` without the error flag, the form filled | yes |
| `turn-limit` | exit code 1, result `error_max_turns` | Limit of 3 turns: stopped in the fourth, with a change of 3.4 kB left in the working copy and no form. |
| `cost-limit` | exit code 1, result `error_max_budget_usd` | Limit of 0.01: stopped at 0.028. The product checks after each answer, so a run exceeds its limit by up to one answer. |
| `time-limit` | the step program ends the process after its time; exit code 143, no result at all | yes, after 8 seconds |
| `no-sandbox` | exit code 1, result `error_during_execution`, no turn; the reason is on the error output | yes, without `socat` |
| `sandbox-broken` | the sandbox is reported on and commands fail with its message | yes, on the machine as delivered |
| `model-error` | exit code 1, result **`success`** with the error flag and the reason `api_error` | yes, in a trial run of the step program on the developer's Mac, with a key that names no workspace |
| `invalid-result` | result `error_max_structured_output_retries`, or `success` without the form | documented, not provoked |
| `failed` | anything else | |

The name of the result alone does not tell success from failure: an error of the model interface
arrives as `success`.

**The pinned workflow.** A job of a called workflow knows the commit the workflow was pinned at
(`job.workflow_sha`), also when the default branch has moved on, and checks out its step program
at that commit. A called workflow gets a secret only when the caller hands it over by name. The
model key of this organisation names no workspace, so the workspace id travels beside it, as a
header.

Consequences proposed for the design; not confirmed by the product owner unless marked:

- The agent job runs on the single-use machine itself, not in a container on it. For runners in
  containers the installation guide states what the sandbox needs, and that an ordinary container
  does not offer it. **Confirmed on 2026-12-06, point 59 of section 11.**
- The job installs what the sandbox needs and makes the two changes to the machine. The step
  tests the sandbox itself before it starts the agent, checks the start message, and reports
  `no-sandbox` or `sandbox-broken` instead of a result.
- The agent is started with the last line of the first table, with settings from a file of the
  job, an empty home directory and an environment of a few values.
- The model key goes through a helper from a file the sandbox hides. The option that removes
  credentials from commands is not used, because of what it does to write access. **Confirmed,
  point 60.**
- Permissions are: commands free inside the sandbox, editing inside the working copy. The sandbox
  is the limit; a fixed list costs twice as much and protects nothing the sandbox leaves open. It
  is a second layer if the sandbox has a hole: in the run with the option that removes
  credentials, the list refused the writes outside that a free command carried out. A step may
  therefore name a list. **Confirmed, point 61.**
- The step takes a patch only from a run that ended as `completed`. What a run that hit a limit
  left behind is kept as evidence and not committed. **Confirmed, point 62.**
- A cost limit holds up to one answer. The turn limit and the time limit of the job stand beside
  it.
- Commands can read the machine outside the working copy. On GitHub's runner there is nothing of
  value there once the key is hidden; for other runners this is a requirement of the installation
  guide.

Not tested: a self-hosted runner and a container with the configuration arrived at; a change
large enough to reach a real limit; a result that does not fit the form; resuming an earlier
session; limiting the network of the agent's own process, which talks to the model endpoint and
is not in the sandbox; the product's own setting for removing single variables from commands
(`sandbox.credentials`); whether generated code activates and passes its tests in an SAP system.

### 12.7 Result of spike SP-5

Run on 2026-12-09 in `spikes/sp5-diff-view`, in Chrome, against the backend with its real runs.
A stand-in for the application router served a Fiori elements application (SAPUI5 1.148, the
long-term version) and set this policy on every answer:

```
default-src 'self'; script-src 'self' https://ui5.sap.com;
style-src 'self' https://ui5.sap.com 'unsafe-inline';
font-src 'self' https://ui5.sap.com data:; img-src 'self' https://ui5.sap.com data:;
connect-src 'self' https://ui5.sap.com; worker-src 'self';
object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

| Question | Result |
| --- | --- |
| Fiori elements under the policy | A list report on the runs and a custom page work; nothing was refused. No `unsafe-eval` is needed. |
| The editor | Monaco 0.58.0 (MIT), built with esbuild into modules the page loads from its own origin, and only when a diff is opened. It shows ABAP side by side and unified, and computes the diff in its worker. |
| The worker | Left to itself, the editor starts its worker from a `blob:` address, which the policy refuses; no diff appears then. ECF therefore tells the editor to start the worker from a file of the same origin, which works with `worker-src 'self'`. |
| Styles | The editor writes style elements and style attributes. Without `'unsafe-inline'` for styles it loses its colours. UI5 was refused nothing on these pages either way. |
| Findings at lines | A mark in the margin with the text on hover, a tint on the line, the text in a row under the line, and a mark in the overview. |
| Themes | The editor follows the light and the dark Horizon theme with its own two themes. |
| CDS | The editor brings no grammar for CDS. One of about twenty lines highlights annotations, keywords, comments and strings. |
| Keyboard | The editor's accessible diff viewer opens with F7. A full assessment of accessibility was not made (requirements S6). |
| Size | What ECF needs of the editor: 4.0 MB in 11 files, 1.1 MB compressed. The whole editor: 5.3 MB. Locally the editor was ready 100 to 180 ms after the page asked for it. |

Fiori elements navigates from a row of the list to the address `Runs(<key>)`; a custom page that
is to open from the list takes that address.

## 13. Risks of the design

| Risk | Effect | Answer |
| --- | --- | --- |
| A4H, the ABAP system of M1, cannot be renewed when its trial licence ends, in some weeks from 2026-12-01 (requirements R24). | No system to test reading, deployment and system checks against. | Work that needs A4H comes first. The successor system is chosen before the licence ends. |
| An agent that can read the SAP system is steered by text in a requirement, a document or source code (D44). | It reads what the review does not need, and what it read can end up in a comment in Cloud ALM. | Three limits that do not depend on the agent: ECF offers it only tools that read; the key ECF uses at ARC-1 allows no table contents, no SQL and no writes; the SAP user behind ARC-1 has display rights only. Everything a tool returns is fenced as material. The entry in Cloud ALM is built from the checked result, and holds no source (VIS-17). |
| The abapGit translator meets table features the spike did not cover: foreign keys, reference fields, includes, indexes. | Tables with these features cannot be deployed until the translator handles them. | The spike showed the basic translation to be small and without loss. The pre-check stops before writing and names the feature; the features are added by need. |
| The where-used list of the system follows the version saved last (section 12.4). | A deletion is carried out although the active version of an object still uses what is deleted, when someone saved a version of that object and did not activate it. | ECF leaves no such versions behind itself; the syntax check of step 8 does not cover objects outside the revision, so this stays a known limit until a check of the users' active versions is added. |
| Deletions in transportable packages leave directory entries until their transport is released (SP-2). | A sandbox cannot be restored cleanly by deleting; an abandoned run leaves traces. | Sandbox packages are local; deletions stay in the work item's transport request; ECF lists what an abandoned run left behind. |
| CAP's event queue does not recover a message whose first attempt was cut off by the death of its instance (SP-1). | A step would wait forever. | The sweep recovers it from ECF's own tables, by the sign of life of the instance; a step runs at least once and counts once. Report to the CAP project. |
| A step that is carried out again after its instance died repeats what ECF cannot find again: a call to a model, a job of the pipeline, the creation of a transport request (section 7.1, the kill test). | Cost for the same work twice; an empty transport request in the SAP system. | Three attempts at most before a person has to look; a living instance is never given up, because it writes its sign of life; the cost limit holds per attempt. Everything else is looked for before it is done again. |
| A programming error in a handler that the queue calls stops the instance: CAP treats it as unrecoverable. | An instance restarts instead of failing one message. | The handlers of ECF catch everything and turn it into the result of the step or leave it to the sweep; nothing is thrown at the queue. |
| Behaviour of the queue with two application versions during a blue-green deployment is untested. | Double execution or stalls during a deployment. | Test before the first productive deployment; until then deploy with a short stop. |
| The patch round trip makes the generation loop slow. | Longer runs, higher cost. | The inner loop stays inside the job; only its result travels. |
| Customers cannot restrict runner groups or network egress as required. | The agent job's isolation is weaker than designed. | The step verifies what it can and reports the rest in the run; the installation guide states the residual risk. |
| CAP's TypeScript typings lag behind releases. | Friction in the backend. | Core domain is plain TypeScript; CAP types are confined to `srv/`. |
| Provider features used here are missing on GitHub Enterprise Server. | Enterprise Server follows later than planned. | Capabilities are declared per adapter; SP-3 notes what each feature needs. |

## 14. Sources

Fact-finding of 2026-11-28; details and links are in the session record of that day.

- CAP: release schedule and versions, event queues and scheduling, PostgreSQL and schema evolution, authorisation and authentication, audit logging, telemetry, deployment to Cloud Foundry and health checks: https://cap.cloud.sap/docs/
- SAP application router and Fiori elements custom sections: https://github.com/SAP-docs/sapui5 ; blue-green deployment and audit retention: https://github.com/SAP-docs/btp-cloud-platform ; Credential Store: https://github.com/SAP-docs/btp-credential-store
- GitHub Apps, permissions and installation tokens: https://docs.github.com/en/rest/apps/apps ; job identity tokens: https://docs.github.com/en/actions/reference/security/oidc ; workflow triggers: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows ; rulesets: https://docs.github.com/en/rest/repos/rules ; secure use of Actions and self-hosted runners: https://docs.github.com/en/actions/reference/security/secure-use ; webhooks: https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks ; check runs: https://docs.github.com/en/rest/checks/runs ; agentic workflows: https://github.blog/changelog/2026-10-28-github-agentic-workflows-generally-available/
- Claude Code in automation: https://code.claude.com/docs/en/headless.md , https://code.claude.com/docs/en/permissions.md , https://code.claude.com/docs/en/sandboxing.md , https://code.claude.com/docs/en/settings.md ; structured outputs: https://platform.claude.com/docs/en/build-with-claude/structured-outputs.md ; models: https://platform.claude.com/docs/en/models/overview.md
- calmcp and ARC-1: read in `../calmcp` and `../arc-1`; ARC-1 command line and exit codes in `../arc-1/docs_page/cli-guide.md`; the statement that ARC-1 does not emit abapGit metadata files in `../arc-1/skills/setup-abap-mirror/SKILL.md`.

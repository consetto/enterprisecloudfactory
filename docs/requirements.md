# Enterprise Cloud Factory: Requirements

| | |
| --- | --- |
| Status | Draft 1.0 for review, consolidated |
| Date | 2026-11-28 |
| History | Drafts 0.1 to 0.11 were written in dialogue with the product owner. This draft consolidates them: requirement ids are renumbered (see the appendix), every requirement is checked against the 38 decisions of section 3, and superseded text is removed. |
| Scope of this document | What the product must do and under which constraints. No architecture decisions beyond those needed to state the requirements, and no code. |
| Basis | Initial goals of the product owner, 38 decisions (section 3), a feasibility study (section 4, sources in section 12), and earlier research notes (`research-software-factory.md`). |

## 1. Purpose and goals

Enterprise Cloud Factory (ECF) is an open-source software factory for SAP and non-SAP
development. It takes work items from SAP Cloud ALM, runs them through a configurable process of
AI steps, automated checks and human approvals, keeps all code in git, and reports the result back
to Cloud ALM.

Goals:

1. **Review requirements automatically** for clarity, completeness and feasibility before work starts.
2. **Review, and optionally draft, the proposed solution** (technical design) before code is written.
3. **Evaluate code before it reaches the target SAP system**, and optionally generate it.
4. **Keep Cloud ALM the system of record** for work items and git the system of record for code.
5. **Let each project define its own process** through process templates: which stages exist, what
   triggers them, who or what performs them, where their results are stored.
6. **Show people what changed**: source and diff, ordered by relevance, next to the AI findings.
7. **Stay independent** of a single git provider, CI system, AI agent or SAP technology.
8. **Feel like part of Cloud ALM.** ECF looks and reads like Cloud ALM, and what the agents did is
   visible in Cloud ALM itself as far as its interfaces allow, so that people who never open ECF
   still see the AI-based lifecycle of their work items.

Non-goals:

- Replacing Cloud ALM, the git provider's pull request UI, or the customer's transport management.
- Replacing Cloud ALM's deployment of ABAP transports to quality, pre-production and production
  (section 3, D11). ECF tracks it and does not perform it.
- Fully autonomous delivery without human approval. A template may reduce gates, but an agent
  never approves, merges or releases (GOV-03).
- A hosted multi-tenant service. ECF is installed per customer (D14).
- A clone of Project Piper or a general CI/CD library. ECF is an AI software factory (D18).

## 2. Terms

| Term | Meaning |
| --- | --- |
| Work item | A Cloud ALM object that a run belongs to: a task of any type (requirement, user story, defect, project task, ...) or a feature. |
| Process template | A versioned, declarative description of a process: stages, triggers, steps, actors, gates, artifact stores, Cloud ALM write-backs. |
| Run | One execution of a process template for exactly one driving work item, pinned to one template version. A run may create or link further work items, among them one feature. |
| Stage | A phase of a run, such as requirement review or code evaluation. Contains one or more steps. |
| Step | One unit of work in a stage: agent step, check step, human approval, Cloud ALM update, pipeline trigger, notification. |
| Gate | The condition at the end of a stage that must hold before the run continues: check results, one or more human approvals, or both. |
| Pipeline | A CI pipeline of the git provider. ECF's own flow is a run of a process template and is not called a pipeline. |
| Requirement engineer | A role of ECF (NFR-01, D61): a person who works on requirements, has them reviewed and approves that a requirement is ready for development. A business person or a functional consultant. |
| Developer | A role of ECF (NFR-01, D61): a person who works on features, starts the stages in which an agent writes a design or code, and takes and changes what was written. The word Cloud ALM uses on a feature. |
| Reviewer | A role of ECF (NFR-01, D61): a person whose approval in a pull request counts. |
| Requester | The person who started a stage or asked for a rework. |
| Accountable person | The person who answers for a change an agent wrote: the requester of the generating stage, unless the template names someone else. |
| Artifact | A result of a step: review report, technical design, diff, check result, evidence. |
| Artifact store | Where an artifact is kept: git, Cloud ALM document, feature description, task comment, library entry, or the ECF database. A feature description is a store only for features ECF created. |
| Agent adapter | The component that runs one AI agent product for an agent step and returns a result in the ECF result format. |
| Git provider adapter | The component that talks to one git/CI product (GitHub, Forgejo, GitLab, ...). |
| Technology adapter | The component that knows one development technology: file format, checks, tests, relevance rules for diffs. |
| Deployment adapter | The component that brings code from git into an SAP system or runtime: ARC-1, abapGit pull, Cloud Foundry deployment. |
| Manifest | A file in an ABAP repository that maps each folder to its package. |
| Sandbox | An SAP system, client or package used only to validate a change before it enters the development system. |
| Environment | A named deployment target of a project in its delivery order, for example development, quality, pre-production, production. |
| Activity entry | What ECF writes to a work item in Cloud ALM after a stage: what was done, by whom, with which result. |
| Status entry | One entry per work item that ECF keeps up to date with the current stage and the pending decision. |
| Deployment owner | Who moves a technology's changes beyond development: Cloud ALM (transports) or ECF (pipelines of the git provider). Set per technology in the template. |

## 3. Decisions taken

These were decided by the product owner on 2026-11-28, D39 to D43 on 2026-11-30, D44 on 2026-12-01, and are binding
for this document. Where a later decision changed an earlier one, the row states what holds now.

| ID | Topic | Decision |
| --- | --- | --- |
| D1 | Product model | Open-source project, installed and operated by the customer. |
| D2 | AI involvement | Configurable per template and stage: AI generates, AI reviews, or no AI; with or without a human gate. |
| D3 | ABAP landscapes | On-premise S/4HANA, S/4HANA Cloud Private Edition, SAP BTP ABAP Environment. S/4HANA Cloud Public Edition later, if it proves feasible. |
| D4 | This document | Markdown in the repository. |
| D5 | Driving objects | The template decides. Requirements and features are mandatory; user stories, defects and other task types must be possible. Documents and library objects are used for documentation and technical design. |
| D6 | Place of approval | The template decides per gate: ECF UI, Cloud ALM status change, or pull request review. |
| D7 | ABAP write path | Pluggable. Agents write files to git only; a deployment adapter brings them into the system. Two adapters: ARC-1 through the ADT interfaces, and abapGit pull as the channel SAP names as endorsed. ECF starts with ARC-1 (D28, D31). |
| D8 | Meaning of "before the system" | The template decides which checks run at which gate and against which target (offline, sandbox, development system). |
| D9 | Agent runtime | Split by step type: text-only steps run in the ECF backend; steps that touch code or an SAP system run in the customer's CI runner. Running every step in CI runners is a later template option. Changed for reading by D44: a backend step may read an SAP system through ARC-1 where configuration allows it. Changed for deployment by D45: no step of the CI runner reaches an SAP system. |
| D10 | AI provider | Agent-agnostic: an agent step is defined by task, inputs and result format; the customer chooses the agent product. |
| D11 | End of a run | ECF follows a feature until it is deployed to production. Up to the development system ECF acts itself: the change is reviewed, checked and present there, the feature is set to a testing status and linked to its evidence. Beyond that the deployment owner differs by technology. **ABAP:** Cloud ALM deploys the transports to quality, where used pre-production, and production; ECF does not deploy but knows and shows the status. **Non-SAP code:** ECF reads the feature status and triggers the pipeline that deploys to the matching environment. The decision to move a feature forward is always taken by people in Cloud ALM. |
| D12 | Technologies in release 1 | ABAP, CAP and UI5/Fiori, generic non-SAP code. SAP Integration Suite is specified here and delivered later. |
| D13 | Licence | Apache-2.0. |
| D14 | Tenancy | One ECF installation serves one customer and one Cloud ALM tenant, with many projects. |
| D15 | First milestone | No milestone without code. Git integration and work on real code are essential from the first milestone on (section 9). |
| D16 | Work that starts in git | Not in release 1. It shall be possible later, for example to link a pull request to a defect or a patch; the design must not prevent it. |
| D17 | Reuse of own and foreign projects | The Cloud ALM client logic of calmcp is shared with ECF as a library; calmcp may be changed to make that easier, since both are projects of the same owner. ARC-1 is a third-party project and is used unchanged, as the deployment adapter ECF starts with (D28) and for reading transport state (D27). ECF gets its own MCP server so that developers can pull information from it directly; a later release is acceptable. |
| D18 | Project Piper | Concepts only, and only those that serve an AI software factory. No code is taken over. |
| D19 | Agent products | Claude is the reference. GitHub Copilot is the candidate for the second adapter. Support for SAP agents that customers build in Joule Studio: see D23. |
| D20 | Storage of process templates | In git: under `.ecf/` in the repository of the project, together with role texts, guidelines, project knowledge and the manifest, and read from the protected branch (GOV-09). A repository shared by several projects can follow with layered configuration. Place decided on 2026-12-04. |
| D21 | Repository layout | Configurable per project: one repository for the project, or several. |
| D22 | Deployment triggers | Which feature status deploys non-SAP code to which environment, including pre-production by tag, is configured in the template. For CAP and UI5/Fiori the template decides who deploys. |
| D23 | Joule Studio agents | On the roadmap, not in release 1. ECF shall integrate with Joule Studio as soon as it is possible, which depends on SAP's delivery (R20). Details are decided later (F23, AI-18 to AI-20). |
| D24 | Language | Release 1 starts with English: the UI and the texts ECF writes. Further languages later. |
| D25 | Default visibility in Cloud ALM | The standard templates start with links, activity entries, the status entry, tags and reports as documents. Work items per agent stage are not part of the default. |
| D26 | Activity on features | As long as Cloud ALM offers no comments on features through its interface, ECF writes no activity for a feature into Cloud ALM. The activity is kept in ECF; the feature carries the link to it. No substitute is built. |
| D27 | Transport state | ECF reads the state of ABAP transports from the SAP systems through ARC-1, since the Cloud ALM Features API gives transport ids only. |
| D28 | One repository per project | ECF starts with one repository for the whole project, so that a feature touching several packages is one branch and one pull request. The package of each ABAP object comes from a manifest in the repository, and the objects are written through ARC-1. The abapGit path needs one root package per repository, hence several repositories or a common super-package; that constraint is accepted for it. |
| D29 | Sign-in | The same model as calmcp and ARC-1: the backend accepts tokens and checks them with exchangeable verifiers. On BTP, XSUAA with role collections. Outside BTP, tokens of any OpenID Connect provider, checked against the provider's published keys, tested with IAS first. CI runners use run tokens issued by ECF; other machine callers use API keys. Local development runs without sign-in on the local address only. |
| D30 | First set-up and project access | Outside BTP, ECF has a local system admin account for the first set-up, to be disabled afterwards. Which Cloud ALM projects a person may see in ECF is derived from the Cloud ALM project team, matched by email, and can be overridden by hand. |
| D31 | SAP API Policy and ARC-1 | Set aside for now. ARC-1 is widely used; ECF builds on it without waiting for a statement from SAP. The risk stays listed (R1). |
| D32 | Change detection in Cloud ALM | ECF reads the Cloud ALM interfaces at intervals. Webhooks are not needed for release 1 and may be added later to shorten the delay. |
| D33 | Platform of the first milestone | SAP BTP Cloud Foundry with XSUAA sign-in, GitHub cloud, and the on-premise ABAP system A4H. A4H is available for some weeks only (R24); its successor is still to be decided. |
| D34 | Unapproved code and the development system | By default, code that no person has approved is not written into the development system; it may go to a sandbox. A template can allow it explicitly for those who want it. |
| D35 | Requirement approval in the first milestone | The person approves the requirement in Cloud ALM as today, informed by the AI review in the comment. ECF reads the approval state and does not write it in the first milestone. |
| D36 | File format of ABAP repositories | Complete abapGit format, including its metadata files. |
| D37 | Diff view in the first milestone | The first milestone includes a basic diff view of ECF's own: side by side, with ABAP highlighting and the findings marked at their line. Ordering by relevance, summaries and the comparison of iterations follow in release 1. Approval of code stays in the pull request. |
| D38 | Requirements without code | A requirement may need no development: in the best case SAP standard covers it and it is met by configuration (customizing). The agents shall find this out before anything is designed or written, and the factory shall support the configuration path. |
| D39 | Form of process templates | A template is one YAML file, checked against a published schema, in a strict form: unknown and repeated keys are errors, and YAML's anchors, aliases and tags are refused. A template has one start, and its stages follow in order; a run waits only at a gate. A template contains no expressions: a condition is always "this declared result of a step is one of these listed values". |
| D40 | Who starts generation from Cloud ALM | Cloud ALM does not say who changed a work item. So Cloud ALM's own authorisations decide who can make the change that a template names as the start, and the accountable person for a stage in which an agent generates is the assignee of the work item, if ECF knows that person with the role the template names. Otherwise the run waits until a person with that role starts the stage in ECF and becomes accountable. |
| D41 | Cost limits | The model interfaces enforce no limit in money. ECF keeps a cost limit itself, in the way each kind of step allows, and shows every cost as its own estimate. A template that sets a cost limit ECF cannot keep, for example for a model without a known price, is refused at activation. |
| D42 | What the requirement review reads | The requirement itself, the titles of the project's other requirements, the project's guidelines, everything linked to the requirement (documents, related work items, links), and from the repository the files under `.ecf/`, the manifest and the list of the objects in it by name. The requirement review gets no tools to read or search code in git: the active code is in the system, which it reads through ARC-1 (D44). The repository is read once ECF is connected to git; until then every review states that it did not see it. ECF opens no web addresses outside Cloud ALM and git. Scope of the repository decided on 2026-12-04. |
| D43 | Model for text steps | The Claude API is called directly. The model is a setting of the installation, Claude Opus 5.5 by default. A request the model declines is passed on to another Claude model unless the installation switches that off; the model that answered is recorded. SAP AI Core's generative AI hub is added when a subaccount with it is available. |
| D45 | Where ABAP deployment runs | Deployment and the system checks run in the ECF backend, as a step of the run engine, without an agent. The backend calls the ARC-1 server the customer operates, with a key for deployment that ARC-1 limits to the packages of the project; this key is not the one agents read with. ECF holds no credential of an SAP system, and no job of a pipeline holds access to one. Decided on 2026-12-03 after tests of four ways to call ARC-1 (architecture, section 12.4). This changes D9 and DEP-01. |
| D46 | Trying a change in the system during an agent step | An agent that generates code gets one tool of ECF to try its change: the backend deploys the agent's patch and returns what activation and the system checks found. The agent never gets a tool that writes to the system itself. The tool writes to the sandbox the project configures. Objects are not created in the development system for trying, unless the template allows it explicitly for customers who prefer that (D34). Where there is neither, the tool is not offered. Built with the step runner. Decided on 2026-12-03. |
| D44 | SAP system access for agent steps in the backend | An agent step in the backend may look things up in the SAP system, so that a review rests on what is really there. The agent runs in the ECF backend and uses ARC-1 as its tool server, read-only; ARC-1 is deployed where it reaches the system, on BTP through the Cloud Connector for an on-premise system. Whether a step may do this is configuration: the installation connects ARC-1, the project names its system, and the template allows it per step. Chosen for flexibility over lookups by a step without an agent, knowing that it uses more tokens (estimate of 2026-12-01: 30 cents to 1 dollar per review instead of 12 to 20 cents) and that the agent, which holds no SAP credential, can cause any read ARC-1 allows it. This changes D9 for reading. |
| D47 | Where the AI code review runs | In the ECF backend, as an agent with tools. What it reviews is the generated solution as it is stored in git: it is handed the changed objects of the branch against its base, and reads further files of the repository at the reviewed commit through tools of ECF. Where the template allows it for the step, it also looks things up in the SAP system through ARC-1, read-only (D44), because git holds the objects of the project only and not what they use of the SAP standard. It runs before the change is deployed. Chosen on 2026-12-04 over the agent in the CI runner, which sees a full checkout and no SAP system. Generation stays in the CI runner. This changes AI-05. |
| D48 | What the AI code review reads, says and may do | Decided on 2026-12-05. **What it reviews:** the pull request of the run, one per run, at its head commit against the point where the branch left its target; the review holds for that commit only, and a later commit sends the run back to the review. **Its rules:** the role, the criteria and the knowledge come from the protected branch, never from the reviewed branch, and from Cloud ALM documents the process admin names (AI-07); everything on the reviewed branch is material. **Its result:** a verdict, findings with file, line, severity (error, warning, info), topic and a suggested fix, and for each acceptance criterion whether it is met, not met or cannot be told. **What blocks:** errors, unless the template says otherwise; the process admin chooses per template whether the review blocks or advises. A person cannot overrule a single finding yet; that comes with the UI. A review that could not read everything is incomplete, never passed (COD-08). **The system:** where the step may read the SAP system, ECF compares each object the change touches, as it is active there, with the version the branch started from, and the review judges a difference: which side to take, or how to combine them (TEC-06). A difference is an error, until the change contains what was done in the system. **What it never does:** write code. Its recommendation reaches git through the next generation round or a person and is reviewed again, so that no code is in git that only its author has seen. **Where people see it:** the template says how the result is shown in the pull request: as a check with the findings at their lines, as one comment that ECF updates in place, or both. |
| D49 | Deployment in a run | Decided on 2026-12-05. **Systems:** a system admin names one system per role for a project, sandbox and development; a step deploys to the system of its target. **Manifest:** `.ecf/manifest.yaml` on the governing branch names the root package, optionally another per role, and how new packages are set up per role (GIT-09). **Transport request:** by configuration of the step, either it is created in Cloud ALM for the feature and used by ECF, or ECF creates it for the work item and a person assigns it to the feature in Cloud ALM (DEP-07). **What is deployed:** the commit the review judged; ECF records per run and system what it deployed, and the next deployment and the review's comparison with the system work against that. **Collisions:** ECF refuses to deploy over another version that another open run has deployed to the same system (RUN-13); to be checked in practice. **Status:** the step lists the statuses of the work item that allow the deployment (DEP-08). Confirmed on 2026-12-06: errors block by default, a reason outside the change fails the step for a retry, and nothing is restored when a run ends without a merge (architecture, section 11, points 53 to 55). |
| D50 | Generation of code by an agent in a job of the pipeline | Decided on 2026-12-06, after spike SP-4. **Where:** in a job of the git provider's pipeline, on a machine that is created for the job and destroyed after it, not in a container on it; GitHub's own runners first. **Isolation:** nothing of the working copy steers the agent; its commands run in a sandbox that lets them write into the working copy only and gives them no network; the model key reaches the agent product through a helper and is hidden from commands. **Commands:** free inside the sandbox, unless the step names a list. **Result:** ECF reads the run of the pipeline it started and takes the result only from a run that called the agent pipeline at a pinned commit; a report by the job follows when ECF can be reached. **Change:** only from a run of the agent that completed; checked against the rules for changes; committed by ECF on the branch `ecf/<display id>-<short title>`, with a pull request opened by ECF. What a run that hit a limit left behind is kept as evidence and not committed. **Order:** the code first, the design stage with the same mechanics afterwards; no container image yet. **Accountable:** a developer starts the stage and answers for the change, until sign-in maps the assignee (architecture, section 11, points 59 to 69, and section 7.12). |
| D51 | The technical design in a run | Decided on 2026-12-08. **Where:** an agent in the backend drafts it; it reads the repository and, where the template allows, the SAP system, through tools that only read. **Form:** one Markdown file in git, `docs/design/<display id>.md` in the delivered template, with fixed parts (SOL-01); the step writes this file and no other. **Approval:** ECF proposes the file as a pull request of its own; merging it approves the design; who wants changes comments or changes the file there; closing it without a merge stops the run (SOL-03). **Two pull requests:** a run has one at a time; the design's is merged before the code's is opened. **After it:** the code is generated to the approved design and reviewed against it. Not yet: the feature in Cloud ALM, the document in Cloud ALM per approved design, an AI review of the design (architecture, section 7.13 and section 11, points 70 to 72). |
| D52 | The feature of a run in Cloud ALM | Decided on 2026-12-08. **When:** after the design is approved. **Which:** the feature an earlier run created for the requirement, else the one a person linked to it when exactly one is linked, else a new one; with several linked features a developer names one. **Content of a new one:** title of the requirement, summary of the approved design, priority, release and scope of the requirement, links to the run, the design and later the code, and the link to the requirement; no comments (D26). **Status:** the feature switches to "in implementation" when code of the run is on a transport request; ECF moves it no further for now. **Later:** features linked to a requirement through a user story (not necessarily in the first release), and reading the transport request of a feature from Cloud ALM (architecture, section 7.14 and section 11, points 73 to 76). |
| D53 | When code reaches the development system | Decided on 2026-12-08. The default order is: the code is in git; people approve and merge its pull request; then ECF brings the approved commit onto a transport request in the development system and runs the system's checks there. This holds also where a project has no sandbox. A project with a sandbox may have the system's checks there before the approval in addition. Bringing a revision into the development system that no person has approved stays the explicit exception of D34 and is used by no delivered template (architecture, section 11, point 77). |
| D54 | Checks without a system | Decided on 2026-12-09. **Where they run:** abaplint runs in the ECF backend: it reads the commit and executes nothing of it. The unit tests execute code of the change, so they run in a job of the repository's pipeline that holds no secret and has no network, started and read by ECF like the agent job. **What counts:** abaplint checks the whole revision, because it needs it to understand the code; only findings in files the change touches count and are shown at their lines, the rest is a number. A failed unit test counts wherever it is, since a change can break a test of another class. **What cannot be checked:** a unit test that needs something an SAP system has and the open-source library does not is reported as not run, with the reason; it is never shown as passed. By default it does not stop the stage; a template can make it stop (`notRun: block`). A check that could not run at all is incomplete and stops the stage (COD-08). **Configuration:** `abaplint.json` from the governing branch, so that a change cannot weaken its own check; a repository without one is checked with a configuration delivered with ECF, and the result says so. The transpiler and the library the tests run on are pinned. **When:** as the first step of the review stage, before the AI review: code of an agent that is blocked goes back to the agent without a review being paid for, and a pull request of a person waits for a commit. The result is the check "ECF offline check" in the pull request. **Format:** one finding format for these checks and the system's checks; a standard export follows. The ABAP cleaner waits (architecture, section 7.15 and section 11, points 78 to 85). |
| D55 | The user interface of the first milestone | Decided on 2026-12-09. One application with two entries: "My work", the start page, lists every run that waits for a person, with what is asked and since when, for me or for all of my projects; "Runs" lists the runs and opens the page of a run with its stages, steps, artifacts, links and the actions the backend offers, by role. The diff view shows the pull request of the run with the findings of all checks at their lines; its editor is Monaco (D37), which spike SP-5 showed to work in a Fiori elements page behind a strict content security policy. The page of a run reads again every 15 seconds while the run is active. Texts are English. The home page with tiles and the project selector (UI-03), sign-in through the application router, and CDS highlighting follow later (architecture, section 11, points 86 to 94, and section 12.7). |
| D56 | Restoring a sandbox, and the ATC | Decided on 2026-12-09. **Restore:** after every check in a sandbox, passed or not, ECF brings the sandbox back to the commit the change started from: objects the check created are deleted, objects it changed are written back. The result of the check stays in the run. This keeps a sandbox free for the next check and keeps it from holding a name the delivery needs, as on a system where the sandbox is a local package beside the development package. When the restore fails, the step fails, says what is left, and those objects stay reserved for the run. A template can leave the objects in a sandbox that should keep them (`restore: keep`). **ATC:** the delivered templates run the ATC in the delivery to the development system, and in the optional sandbox check, with the default variant of the system unless the template names one; errors block. **Trying a change while the agent works** (D46) waits for the job being able to reach the backend, which comes with the deployment of ECF; until then the system's findings reach the agent through the sandbox check and the return of the run (architecture, section 7.11 and section 11, points 95 to 99). |
| D57 | What the real test of the sandbox check showed | Decided on 2026-12-10, after the test with a CDS view and a class on A4H. **Object types without the ATC:** a check variant can have nothing for an object type; the classic variant `DEFAULT` of A4H has nothing for CDS views, and the check then counts as not run, which never passes (COD-08). A template can name the object types the ATC is left out for (`atcExcept`); such objects are shown as left out, never as passed. **An agent that changes nothing:** when an agent answers findings with no change and an explanation, the step fails as before, and ECF keeps the explanation and shows it as part of the reason, so that a person can decide. **Open:** the default variant of a system can block a design that people approved, as the ABAP Cloud variant does for clean core level C; a project names its variant in the template until single findings can be overruled with a recorded reason (architecture, section 7.11 and section 11, points 39, 100 and 101). |
| D58 | The UI after the first milestone: home page, settings, requirements, features, pull requests | Decided on 2026-12-10, from the product owner's requirements for the UI, to be built before the hardening. **Home page:** tiles per area, with numbers: "My work" (what waits for me), "Runs", "Requirements", "Features", "Pull requests". The lists "My work" and "Runs" stay as built. **Header:** a project selector that scopes the tiles and every list, with "All projects" as the default; a user menu with "Settings" and "About", as in Cloud ALM. **Settings:** the theme, light, dark, the two high-contrast themes or "as my device", kept per user in ECF; notification settings; more later. **Notifications:** a bell in the header with a list: a decision waits for me, a run I answer for failed, a time limit is close; each kind can be switched off. Email follows with the deployment (RUN-06). **Requirements:** a list of all requirements ECF reads from the connected projects, with their ECF state and a filter for those with ECF activity, and a page per requirement for business consultants: the Cloud ALM information, read-only, with its "as of" time and a link to Cloud ALM, and what ECF knows in plain words: where the requirement stands, the review with its verdict, recommended approach and open questions. **Features:** a list and a page per feature with the files changed for it, their source as the main branch holds it, their versions as commits, a comparison of any two versions, and where the feature is deployed. Code that did not go through ECF is not shown. Requirement and feature link to each other; user stories follow later. **Pull requests:** the pull requests of ECF's runs, open ones first, with the state of the checks and who must act. Built in four slices, each shown before the next: home with settings and project selector; requirements; features and pull requests; notifications (architecture, section 7.17 and section 11, points 102 to 108). |
| D59 | Additions to the backlog | Decided on 2026-12-11 by the product owner, all for later than the first milestone. **Measures** of the factory from the data of its runs (UI-20). **Questions** as a result of an agent step, answered by a person (AI-22). **Shared knowledge** for several templates, pinned by commit (TPL-25). **Trial** of a template version on reference requirements before activation (TPL-26). **Proposals** for the guidelines from repeated rejections, as pull requests people review (AI-23). A **chat interface** is taken up for consideration in later stages (UI-22). Suggested order: UI-20, AI-22, TPL-25, TPL-26, AI-23. |
| D60 | Further additions to the backlog | Decided on 2026-12-11 by the product owner. **Readiness** of a project for the factory, as a report with levels (TPL-27). A **code review** that checks its own findings, reviews a later commit for what changed, and can leave paths out (COD-15). A **scan for secrets** before ECF commits (COD-16). **Limits above the templates**: a budget per project, and rules a template cannot switch off (GOV-13). These four are candidates for release 1; the release is not decided. For later: **checks of behaviour** in the sandbox with evidence (COD-17), the **split** of a large requirement, possibly into user stories (SOL-08), templates that **start at intervals** (TPL-28), **telemetry** to the customer's collector (NFR-22). |
| D61 | The roles of ECF | Decided on 2026-12-12 by the product owner, after trying the UI. The roles are named after the people of a project and, where Cloud ALM has a word, after Cloud ALM, and the role that asked for work is split by what it works on. **The roles:** Viewer; **Requirement Engineer** (works on requirements: has them reviewed, answers what a review asks, approves that a requirement is ready for development; a business person or a functional consultant); **Developer** (works on features: starts the stages in which an agent writes a design or code, takes and changes what was written; covers the architect, as Cloud ALM's word on a feature is Developer); **Reviewer** (approves pull requests); **Process Admin** (process templates; "process owner" means the owner of a business process in an SAP project); **System Admin** (connections, projects, the switch that stops all agents); Auditor. They replace viewer, contributor, approver, process owner, administrator and auditor: the contributor became requirement engineer and developer, the approver the reviewer. **Whose turn it is in a run:** a run belongs to the requirement engineers while it works on the requirement alone (a review of the requirement, a write to Cloud ALM, an approval there), and to the developers from the first stage that works in git or in an SAP system or for which a person answers for what an agent writes; it stays theirs to its end. Whoever's turn it is pauses, resumes, cancels and repairs the run (RUN-04). **Role and assignment:** a role says what a person may do; whom Cloud ALM names on a work item (Responsible on a requirement; Responsible, Developer, Tester on a feature) says who is asked first. Everyone with the role may act. **A requirement engineer sees everything**, the technical side read-only. **No role** for Cloud ALM's change manager and deployment manager: their work begins where ECF's ends. **Tester** becomes a role together with a stage in which a test is confirmed; there is none yet. **Approvals in Cloud ALM** cannot be prevented and Cloud ALM does not say who made a change: the accountable person is then the Responsible of the requirement if ECF knows them as a requirement engineer, otherwise the run waits until a requirement engineer confirms in ECF, and the audit record says which of the two it was (not built; today the change in Cloud ALM counts as it is, D35). **Separation of duties** (GOV-02) becomes a setting of the process template per approval, strict when the template does not say: the approver is not the person who started the stage, wrote the requirement or pushed to the branch (built on 2026-12-16 for approvals in a pull request: `separation: strict`, the default, or `author`. Left out are who opened the pull request, wrote one of its commits, started a stage of the run or answers for one, or started the run. Not built: who wrote the requirement, which ECF does not know; and approvals in Cloud ALM, where nobody is named). The names are in the role collections of an installation, so they were changed before the first deployment. |
| D62 | A run finds the pull request a person wrote | Decided on 2026-12-13 by the product owner, after trying the template for a change a person wrote: the run failed for lack of a pull request, and nothing said how one gets there. ECF attaches the open pull request that names the work item by its display id in its branch or its title, when exactly one does; any other one a developer chooses from the list of the open pull requests of the repository. A pull request from a fork is never taken this way. |
| D63 | Who sees a project | Decided on 2026-12-21 by the product owner, for the finding of the code review that every person with a role read every project. D30 is built as written, and four things are settled with it. The team of Cloud ALM and the decisions of a system admin are built together. A system admin sees every project, because they connect projects and decide who reaches them; a process admin manages the templates of the installation and sees the content of the projects they reach only; an auditor reads the audit record and nothing else. Any role in a team of the project gives the reach: what a person may do stays with the roles of ECF. A system admin sees and decides who reaches a project in a table on the administration page. |
| D64 | What a run may cost | Decided on 2026-12-21 by the product owner, for the finding of the code review that a run had no cost limit. The limit of a run is set in its template, next to the limits of the steps, with a limit of the installation for templates that name none; the delivered templates name one. It stops an agent step before it starts: what the run has cost so far and the limit of the step must fit. A process admin raises the limit of a single run, on the audit record, and whoever steers the run retries the step. A budget per project and month (GOV-13) is not built now. The switch that stops all agents also ends the jobs of agents that run at the git provider; short calls of a model in the backend finish. |
| D65 | A check when a feature is tested | Decided on 2026-12-22 by the product owner. ECF had no step for the moment a feature is set to "Successfully Tested": a run can start then, but the checks of the system only cover what ECF deployed from git, and the AI review only a pull request. ECF gets such a step in release 1 (COD-18): it reads the transport requests of the feature, checks their content through ARC-1 against the specification, and checks the quality of the code, the ATC among it. Decided with the design on the same day. **Findings:** on the page of the feature in ECF, and as one comment on the feature in Cloud ALM with the summary and a link. **A check that fails:** in release 1 ECF tags the feature, with `ECF-check-passed` or `ECF-check-failed`, and takes the other tag away when the result changes; the run ends with that, without a gate in ECF. People move a feature forward in Cloud ALM (D11), and SAP supports an action in the release of a feature that ECF can be tied to later. **System:** the development system of the project. **Specification:** the requirements linked to the feature, their approved designs in git where ECF wrote them, and the documents linked in Cloud ALM. **Code that is not in git:** by a setting of the template either a failure of the check, or ECF opens a pull request with the version of the system and the check passes when everything else passed; the pull request stays open for people to approve, and the comment on the feature links to it. Open: how the step is tried, since the test system is not connected to Cloud ALM. **Changed on 2026-12-22 by the product owner, after a trial on the test tenant:** Cloud ALM keeps no tag that is set for a feature through its interface, offers no comment on a feature (D26), and lets a link be added but not renamed. So neither the comment nor the two tags can be written. Instead ECF adds one link to the feature per check, when the run has ended, named after the time and the result ("ECF check 2026-12-22 14:05 UTC: failed, 2 errors") and leading to the run in ECF, where the findings and the pull request are. The links of a feature are the history of its checks; the newest tells which result holds. Once the client for Cloud ALM can delete a link, ECF may keep one link and replace it. |
| D66 | Additions to the backlog from a look at a competitor | Added on 2026-12-24 at the request of the product owner, after an analysis of sovanta's AI Factory and SHAPE (section 12), all for later. The first covers the way from an idea to a prioritised backlog and the reuse of parts, the second the gathering of requirements from stakeholders by agents; ECF begins with a requirement that exists. Seven ideas are not covered yet: a requirement **drafted from rough notes** (REQ-09), requirements **compared by value and effort** (REQ-10), **questions to stakeholders** beyond the owner of the requirement (REQ-11), **reuse across projects** before something new is designed (SOL-09), a **clickable prototype** of a user interface before it is built (SOL-10), the **choice of a model by level** (AI-24), and **Jira** as a source of work items (CALM-20, decided by the product owner on the same day). Already covered: contradictions and duplicates between requirements (REQ-01), delivery along predefined paths (process templates, TPL-15), knowledge for several templates (TPL-25), and what is live in which version (UI-18, UI-19 and the pages per feature, D58), own processes and own agent roles (TPL-01, AI-13), a form-based editor for them (UI-21), and an MCP server for developers' AI tools (AI-21). Not taken over: a portfolio or project management of ECF's own, since Cloud ALM, or Jira where a project uses it, stays the system of record. |

## 4. Feasibility summary

Researched on 2026-11-28. "Verified" means read in a primary source or in the local Cloud ALM
OpenAPI specifications; "reported" means secondary sources only; "open" means it needs a spike
(section 11).

| # | Topic | Verdict | Finding and consequence |
| --- | --- | --- | --- |
| F1 | Cloud ALM read/write of work items | Feasible (verified) | Tasks API: full create/read/update for all task types, comments, tags, relations, 20 custom fields. Features API (beta): create, read, update including status on a fixed transition list. |
| F2 | Cloud ALM change events | Available (verified); not used in release 1 | External API Management sends webhooks: `TASK.CREATED/UPDATED/DELETED`, `FEATURE.CREATED/UPDATED/DELETED`, `WORKFLOW.STARTED/CANCELED/PING`. The payload holds the full object but no previous values, and retry behaviour is undocumented, so a receiver needs its own state and a second way to find changes. Release 1 reads Cloud ALM at intervals instead (D32). |
| F3 | Events for documents, test cases, library objects | Not available (verified) | These can be artifact stores, and can be watched only by reading their modification time at intervals. |
| F4 | Custom statuses in Cloud ALM | Not available (no evidence found) | Templates must map stages onto the fixed statuses, refined by tags or custom fields. ECF keeps its own stage state. |
| F5 | Requirement approval | Feasible (verified on the tenant, section 11.1) | A requirement in "Ready for Approval" can be set to Approved or Rejected through the Tasks API; the decision is then final in Cloud ALM. This fits a requirement review gate directly. Checked again on 2026-11-30 with ECF itself: both values are read and end the run that waits for them. Cloud ALM also offers a workflow hook for it (`WORKFLOW.STARTED`), which needs webhooks and is not used in release 1. |
| F6 | Cloud ALM documents as design store | Partial (verified) | Documents can be created and deleted, not edited: title and body cannot be changed through the API, and images are removed when a body is read. Each design revision is therefore a new document. |
| F7 | Transports and deployment in Cloud ALM | Not available via API (verified) | Transports can be read, not assigned or deployed; "Ready for Production" cannot be set through the API, but every feature status can be read. "Ready for Production" to "Deployed" can be set. This supports D11: ECF tracks ABAP deployment, and for other technologies reacts to the status people set. The live service metadata (2026-11-28) describes a transport of a feature by its id only, without system or import state: the Features API does not tell which environment a transport has reached. ECF reads the state of transports from the SAP systems instead (D27). |
| F8 | Identity in Cloud ALM | Technical user only (verified) | No named-user flow. Cloud ALM shows the API's technical user as the author, so ECF must hold the audit trail of who decided what. |
| F9 | Cloud ALM limits and defects | Verified | 500 requests per 5 seconds per tenant, shared with all clients. No optimistic locking. Rich text is not fully sanitised by the server. Changes made through the API fire events only with header `X-Calm-Notification: true`. |
| F10 | Triggering pipelines from outside | Feasible (verified) | GitHub `workflow_dispatch` (returns the run id since February 2026), Forgejo workflow dispatch endpoint, GitLab pipeline triggers with inputs. Forgejo has no check runs, deployments or app identity; these must be optional capabilities. |
| F11 | ABAP in git | Partial (verified) | On-premise and private cloud: abapGit or gCTS; abapGit and gCTS repository formats differ. abapGit has no built-in remote interface, so a pull triggered from outside needs a wrapper; community wrappers exist (an HTTP handler aimed at AI coding tools, RFC function modules, a command line client), and abapGit itself gained a pull class that runs without UI in October 2026, not yet in a release. BTP ABAP Environment: SAP's documentation for software components with the customer's own git states that changing code in the remote repository and importing it is not allowed. Code written outside the system therefore cannot come in through software component pull there. ARC-1 writes objects through the ADT interfaces without abapGit, and its git tool can trigger an abapGit pull where abapGit's ADT backend is installed. |
| F12 | Writing ABAP through ADT | Technically feasible, policy risk (verified) | SAP API Policy 4.2026a and its FAQ treat ADT APIs as internal, usable only through endorsed channels (Eclipse ADT, abapGit, SAP tooling). Direct ADT clients are not named. The product owner has set the question aside for now (D31). |
| F13 | Checking ABAP without a system | Partial (verified) | Offline: abaplint (245 rules), ABAP cleaner, unit tests in the transpiler, AI review. System required: compiler syntax check, activation, ATC, ABAP Unit, release-state checks. |
| F14 | LLM quality on ABAP | Verified (one benchmark) | First-attempt success about 20 to 25 percent, about 75 percent after five rounds of compiler feedback. Generation needs a bounded feedback loop with real checks. |
| F15 | Project Piper | Not usable as a dependency; a source of concepts (verified) | Archived on 2026-12-31 with critical fixes only until then; the GitHub Action is already archived. ECF must ship its own CI steps. The repository stays readable. ECF takes over selected concepts and no code (D18, section 4.1). |
| F16 | CAP and UI5/Fiori | Feasible (verified) | File-native, with `cds lint`, UI5 linter, and SAP's official MCP servers for CAP, UI5 and Fiori. |
| F17 | Integration Suite | Partial (verified) | SAP's native git feature is UI-driven and not automatable. Automation goes through the design-time artifact API (15 requests per second). BPMN and mapping XML diff poorly as text. |
| F18 | ECF UI as CAP application | Feasible, diff view partial (verified) | CAP offers persistent queues and scheduling. UI5 has no diff control; a custom control is needed. Endpoints that git providers and CI runners call need their own check outside the user login. |
| F19 | Market gap | Inference | No product found is driven by Cloud ALM status, with customer-defined gates, neutral towards git providers, covering ABAP and non-SAP code. |
| F20 | Showing ECF's work inside Cloud ALM | Partial (verified in the API specifications; display in the Cloud ALM UI open, S10) | **Tasks of all types:** comments can be created, changed and deleted; links (name up to 500 characters, `https` only) can be created, changed and deleted; tags and 20 custom fields are writable. **Features:** links and external references (an id chosen by the caller plus a name) can be created and deleted, not changed; tags are read-only. Comments on features exist in the Cloud ALM UI and are announced for the API (product owner, 2026-11-28); the Features API specification 1.0.6 read for this study does not contain them yet, and neither does the live service metadata of a tenant in region eu20, read on 2026-11-28. **Documents and library entries:** links and tags. **Projects:** external integration items with title, type, external id and link. Consequence: the activity of agents is easy to show on tasks; on features it will be equally easy once the comments interface is released, and is kept in ECF until then (D26). |
| F21 | Sign-in on and off BTP | Feasible; off BTP only with own implementation (verified, licence terms open) | Cloud ALM users sign in through the customer's Identity Authentication tenant (IAS), which can stand in front of a corporate identity provider. The Cloud ALM interfaces identify people by a user id that is normally the email address, with no further stable id, and carry no per-user authorisation. CAP supports IAS and XSUAA out of the box and recommends IAS for new projects; it has no built-in support for other OpenID Connect providers, and the SAP application router and Authorization Management Service depend on BTP service instances. Outside BTP, sign-in, sessions and role mapping are ECF's own implementation whichever provider is used. Whether IAS may be used for a non-SAP application without charge is not verified. Decided in D29. |
| F22 | Several ABAP packages in one repository | Partial (verified) | abapGit maps one repository to one root package with its sub-packages. Several unrelated top-level packages in one repository are not supported, and a system refuses two abapGit repositories on the same git address. A request for this was declined in 2019 and a newer one is open with low priority. What exists: one super-package with sub-packages (folder logic "full" allows any sub-package names), several namespaces per repository, and since September 2026, unreleased, binding sub-folders of one repository to different systems. gCTS can hold several packages in one repository (secondary sources only). BTP ABAP Environment: one software component equals one repository with one structure package. With ARC-1 as deployment adapter the limit does not apply (D28). |
| F23 | Agent products besides the reference | Partial (verified; availability statements of SAP conflict) | **Joule Studio agents** (new edition): reachable without the Joule chat through SAP's Agent Gateway with the Agent2Agent protocol (A2A 0.3.0), custom agents included. SAP announced general availability for October 2026, while other SAP pages of the same week still say it is not yet generally available. Invoking an agent needs the token of a named user; a pure service identity is only allowed for discovery. The agents call SAP interfaces as tools and have no access to files, git or a shell, so they suit text-only steps (feasibility review, design review), not code steps. The new edition does not yet support external MCP servers, document grounding or S/4HANA Private Edition; the classic edition has those but no documented way to be called from outside. No enforcement of a result schema. **GitHub Copilot CLI:** runs without interaction on any checked-out repository, also outside GitHub, and suits both step types. It has no result-schema option, and an identity that is not a person's exists only inside GitHub Actions or with the customer's own model key. Copilot's cloud agent and code review work on GitHub repositories only. **A2A** is at version 1.0 under the Linux Foundation, with SAP, Microsoft and Google among others in the steering committee; Claude Code and Copilot do not speak it natively. |

### 4.1 Concepts adopted from Project Piper

Read in the repository `SAP/jenkins-library` at commit `9d368f4` (2026-11-11). Piper solved the
problem of running the same SAP delivery steps on several CI systems. ECF takes over only the
concepts that serve an AI software factory, and no code (D18). A concept in this table is a
candidate, not a commitment: it is dropped where the factory does not need it.

| # | Piper concept | Where in Piper | Adopted as |
| --- | --- | --- | --- |
| P1 | Every step is described by a metadata file: parameters with their scope, secrets, outputs, container. Code scaffolding and documentation are generated from it. | `resources/metadata/*.yaml` (118 steps) | STEP-01 |
| P2 | One step runner detects the CI system it runs in (Jenkins, Azure DevOps, GitHub Actions, unknown) and offers the steps the same way everywhere. | `pkg/orchestrator` | STEP-02, GIT-05 |
| P3 | Layered configuration: step parameter, stage, step, general, custom defaults shared across projects, built-in defaults. | `documentation/docs/configuration.md` | TPL-16 |
| P4 | Steps in a stage become active by conditions: a configuration key is set, or the repository contains files of a pattern. | `resources/com.sap.piper/pipeline/stageDefaults.yml` | TPL-17 |
| P5 | Steps hand named values to later steps through a shared pipeline environment (commit id, transport request id, artifact version). | `pkg/piperenv` | RUN-10 |
| P6 | A fixed, named stage vocabulary with documented extension points, instead of free-form pipelines. | `documentation/docs/stages/` | TPL-18 |
| P7 | Throwaway system: create a BTP ABAP Environment system, clone the repositories, run ATC and ABAP Unit, delete the system. | ABAP environment pipeline: Prepare System, Clone Repositories, ATC, AUnit, Post | COD-07, S7 |
| P8 | Pull an exact commit into the system; a repository list names several software components with branch and commit. | `abapEnvironmentPullGitRepo` (`commitID`, `repositories`) | DEP-06 |
| P9 | Roll back to a given commit, to the last commit marked successful, or to the previously active one. | `gctsRollback` | DEP-10 |
| P10 | Checks run on a selectable scope of objects, for example only what changed. | `gctsExecuteABAPQualityChecks` (`scope`) | COD-11 |
| P11 | Check results are written in a standard format (Checkstyle) with a severity threshold that fails the step. | `abapEnvironmentRunATCCheck` (`failOnSeverity`), `gctsExecuteABAPQualityChecks` | COD-12 |
| P12 | Traceability ids live in git commit messages as labelled lines and are read back from the log between two refs. | `transportRequestReqIDFromGit`, `transportRequestDocIDFromGit` | GIT-11 |
| P13 | Before uploading, check in the change management tool that the change is still in development. | `isChangeInDevelopment` | DEP-08 |
| P14 | Verify that branch protection rules and mandatory status checks are in place. | `githubCheckBranchProtection` | GIT-13 |
| P15 | Each tool result gets a record that locates it in the tool's backend (tool, instance, keys, URL); a summary of all scan results is produced as Markdown. | `pkg/toolrecord`, `pipelineCreateScanSummary` | COD-13 |
| P16 | Security and compliance scanners are optional steps of dedicated stages. | Security and Compliance stages | COD-14 |
| P17 | Knowledge of which SAP interfaces a pipeline calls: the BTP ABAP Environment communication scenarios (software components `SAP_COM_0948`, ATC `SAP_COM_0901`, ABAP Unit `SAP_COM_0735`), gCTS, Cloud Transport Management, Integration Suite design-time artifacts. | `pkg/abaputils`, `pkg/gcts`, `pkg/tms`, `pkg/cpi` | Read as documentation for TEC-02, TEC-09, TEC-10 and spike S3; nothing is copied |

Not adopted: the Jenkins shared library and its Groovy stage extensions (ECF templates allow no
scripting, TPL-06); the breadth of 118 steps (ECF keeps a small set and adds through adapters);
telemetry that is on by default.

## 5. Users and roles

The table lists whom ECF serves. The roles ECF enforces for authorisation are those of NFR-01; a
person can hold several of them.

| Person or actor | Uses ECF to |
| --- | --- |
| Requirement owner (business analyst, functional consultant) | See AI review findings on a requirement, answer open questions, resubmit. |
| Solution architect | Review or author the technical design, approve the solution gate. |
| Developer | Follow or perform implementation, inspect diffs and check results, fix findings. |
| Reviewer | Decide at a gate, with findings and diff in view. |
| Tester | See what was delivered for a feature and its evidence. |
| Process admin | Create, version and assign process templates. |
| System admin | Connect Cloud ALM, git providers, SAP systems, agents; manage users, secrets, budgets. |
| Auditor | Read the complete history of a run without being able to change anything. |
| AI agent | Non-human actor with its own identity; performs agent steps only. |

The roles and the people they are for (D61):

| Role | For | May |
| --- | --- | --- |
| Viewer | Everyone, the tester among them | See everything of the projects they have access to; change nothing |
| Requirement Engineer | Requirement owner | Work on requirements: start a run for one, steer it while it works on the requirement alone, approve that it is ready for development |
| Developer | Solution architect, developer | Work on features: start the stages in which an agent writes, steer the run from there on, attach a pull request, name a transport request or a feature |
| Reviewer | Reviewer | Approve pull requests |
| Process Admin | Process admin | Check and activate process templates |
| System Admin | System admin | Connect projects, repositories and systems; map git accounts; stop all agents |
| Auditor | Auditor | Read the audit record and have it verified |

## 6. System context

ECF consists of a backend with its own user interface, and a portable step runner that executes
inside the customer's CI system. It connects to four kinds of external systems.

| External system | Direction | Purpose |
| --- | --- | --- |
| SAP Cloud ALM | out: API, read at intervals and written (webhooks later) | Work items, status, comments, documents, links. |
| Git provider and its CI (GitHub; later Forgejo, GitLab, others) | in: webhooks; out: API | Repositories, branches, pull requests, diffs, pipeline triggers, pipeline results. |
| SAP systems and runtimes | ABAP: from the backend through the ARC-1 server the customer operates, for reading, deployment and transport state (D44, D45). Other runtimes: from the CI runner through a deployment adapter | Sandbox and development systems, BTP runtimes; later systems for reading only. |
| AI agents and model endpoints | from backend and CI runner, through an agent adapter | Review and generation. |

ECF's backend holds no SAP credentials and needs no direct network path to the customer's SAP
systems (D9). Where it reads transport state, it does so through an ARC-1 endpoint that the customer
operates and secures (DEP-11).

## 7. Functional requirements

Release column: **M1** = first milestone, which is part of release 1 (section 9.1); **1** = rest of
release 1; **L** = later. Where a requirement is split, the cell says which part belongs where.
Wording: "shall" is mandatory for the stated release.

### 7.1 Cloud ALM integration

| ID | Requirement | Rel. |
| --- | --- | --- |
| CALM-01 | ECF shall connect to one Cloud ALM tenant through OAuth 2.0 client credentials of a Cloud ALM API service instance, and shall report which API scopes are missing for the configured templates. | M1 |
| CALM-02 | ECF shall detect changes in Cloud ALM by reading its interfaces at a configurable interval, one minute by default (D32): tasks per connected project by their change time, features by their modification time. It shall need no inbound connection from Cloud ALM and no set-up in Cloud ALM beyond the API service instance. | M1 |
| CALM-03 | ECF shall store the last known state of every watched work item and derive transitions (status, sub-status, approval state, tags, custom fields, assignee) by comparing an incoming state with the stored one. | M1 |
| CALM-04 | Because some changes do not move the change time of an object (tested on 2026-11-28: tags, comments and links of a task, and links of a feature) and deletions do not appear in a read by change time, ECF shall in addition compare the watched objects completely at a longer, configurable interval. Processing shall be idempotent: reading the same state twice has the same result as reading it once. | 1 |
| CALM-05 | ECF shall support as driving objects: requirements, user stories, defects, project tasks, sub-tasks and other task types, and features. The template names the type. | M1 requirement and feature; 1 other types |
| CALM-06 | ECF shall follow and create the links between work items that a template needs: requirement to user story or task, task to feature, task or feature to document, feature to URL. A feature that is linked to a requirement only through one of its user stories shall be found as well (D52). | M1; 1 the path through user stories |
| CALM-07 | ECF shall write back to Cloud ALM as configured in the template: status and approval state within the transitions Cloud ALM allows, comments on tasks, and on features once the interface offers them (VIS-06), tags, custom fields, feature fields, new documents, library entries, URL references to pull request, pipeline run and ECF run. | M1 |
| CALM-08 | ECF shall recognise changes it made itself, by comparing what it reads with what it wrote, and shall never trigger a run from its own write unless the template says so. | M1 |
| CALM-09 | ECF shall read an object again immediately before updating it and report a conflict if it changed since ECF last read it. Cloud ALM offers no locking, so this narrows the window in which a newer edit can be overwritten and does not close it. | M1 |
| CALM-10 | ECF shall write only sanitised rich text to Cloud ALM: no active content, no references to hosts other than Cloud ALM and configured hosts, and no loss of images in a feature description it updates. | M1 |
| CALM-11 | ECF shall stay within the Cloud ALM rate limit with a configurable share of the tenant's budget, and shall queue and retry reads; a write that Cloud ALM may have processed shall not be repeated before ECF has read whether it took effect. | M1 |
| CALM-12 | ECF shall name the acting person or agent in every Cloud ALM comment or document it writes, because Cloud ALM records only the technical user. | M1 |
| CALM-13 | ECF shall act on the approval state of a requirement as read from Cloud ALM. Where the person approves in Cloud ALM, ECF continues when it reads Approved, stops when it reads Rejected, and records that the decision was taken in Cloud ALM (D35). Where the template has the decision taken in ECF, ECF sets Approved or Rejected only on the recorded decision of a person (GOV-10). | M1 reading; 1 writing |
| CALM-14 | ECF shall treat text read from Cloud ALM as untrusted input to AI agents (AI-09). | M1 |
| CALM-15 | ECF shall follow the feature of a run until it is deployed to production or withdrawn: read its status and its assigned transports with their state, by reading at intervals, and keep the history of these changes with their time. | 1 |
| CALM-16 | ECF shall determine which environment a feature has reached from two sources: the feature status and transport ids from Cloud ALM, and the state of those transports read from the SAP systems (DEP-11). Where no SAP system is connected for reading, ECF shall show the feature status only and say so. | 1 |
| CALM-17 | ECF shall warn when a feature of a run has reached a testing status without an assigned transport although the run produced one, and when a feature moves forward while a gate of its run is still open. | 1 |
| CALM-18 | ECF shall be able to receive Cloud ALM webhooks for tasks and features as an addition that shortens the delay. Reading at intervals stays in place and stays the basis, so that a missed or duplicated webhook changes nothing in the result. With webhooks, ECF shall also support Cloud ALM's workflow hooks for requirements and features. | L |
| CALM-19 | ECF shall watch documents and library objects by reading at intervals and allow them as triggers. | L |
| CALM-20 | ECF shall be able to take work items from Jira instead of Cloud ALM, chosen per project, through an adapter of its own behind the same interface: read issues and their changes, write back status, comments and links. For such a project Jira is the system of record for work items. What depends on Cloud ALM alone, such as features with their transports and the approval state of a requirement, is reported as not available or mapped by the template. To be decided before it is built: whether a project can use both, with requirements in Jira and features in Cloud ALM (D66). | L |

### 7.2 Process templates

| ID | Requirement | Rel. |
| --- | --- | --- |
| TPL-01 | A process template shall be a declarative text document stored in a git repository (D20). ECF loads a template from a named revision, validates it and activates it; the revision is the template version. Changes to a template go through the repository's normal review. | M1 |
| TPL-02 | Templates shall be versioned. A run stays on the version it started with; a new version applies to new runs only. | M1 |
| TPL-03 | A template shall be assignable to a Cloud ALM project, optionally narrowed by work item type, tag, custom field or workstream, so that one project can use several templates. ECF shall reject an activation that would let two templates match the same work item. | M1 per project; 1 narrowing |
| TPL-04 | A template shall define what starts a run and an ordered list of stages. Per stage: steps, gate, target on rejection, time limit and escalation. A stage begins when the stage before it is complete, and a run waits only at a gate (D39). When the time limit of a gate passes, the run is marked as overdue and keeps waiting; telling people follows with RUN-06. | M1 |
| TPL-05 | The start of a run shall be one of: a Cloud ALM transition of a named object type (status, approval state, tag or custom field reaching a value), or a manual start in ECF. What happens in git (a pull request reviewed, merged, closed) reaches a run as the decision at a gate. A run that starts in git follows with D16. | M1 |
| TPL-06 | Step types shall be a fixed set: agent step (mode generate or review), check step, pipeline trigger, Cloud ALM update, notification. A human approval is part of a gate. Scripts and expressions inside a template are not supported: a condition is always "this declared result of a step is one of these listed values" (D39). | M1 |
| TPL-07 | Per agent step the template shall define: purpose, agent adapter, instructions and review criteria (or a reference to them), inputs, the artifact produced and its store, the maximum number of rework iterations, a cost limit. | M1 |
| TPL-08 | Per human approval the template shall define: who decides (Cloud ALM role, team, assignee, or named ECF role), how many approvals are needed, and the channel: ECF UI, Cloud ALM status change, or pull request review. | M1 pull request, and the approval state in Cloud ALM for requirements; 1 other channels |
| TPL-09 | Per artifact the template shall define the store: file in git (path pattern), new Cloud ALM document (type, linked object), description of a feature ECF creates, task comment, library entry, or ECF database only. | M1 git and task comment; 1 other stores |
| TPL-10 | Per check step the template shall define the checks, the target (offline, sandbox, development system), and which findings block the gate. | M1 |
| TPL-11 | A template shall map its stages to Cloud ALM statuses, tags or custom fields, so that the position of the run is visible in Cloud ALM. | M1 |
| TPL-12 | A template shall define where a rejected stage returns to. Rework loops shall be bounded; when the bound is reached the run stops and a person is notified. | M1 |
| TPL-13 | A template shall be able to trigger a named pipeline of the git provider with parameters when a Cloud ALM transition occurs, independent of any AI step. | M1 |
| TPL-14 | ECF shall validate a template before activation: unknown objects, statuses Cloud ALM does not allow, missing adapters, missing API scopes, unreachable stages, human approvals without a reviewer, and gates that lead to an approval in Cloud ALM, a merge or a deployment without a human approval (GOV-10). | M1 |
| TPL-15 | ECF shall ship standard templates: full ABAP feature process, review-only process, defect fix, generic code change. | M1 one template; 1 the others |
| TPL-16 | Configuration shall be layered, the more specific level winning: run parameters, project, template, organisation defaults shared by all projects of an installation, built-in defaults. ECF shall show for every effective value which level it came from. | 1 |
| TPL-17 | A step shall be able to state an activation condition: a configuration value is set, or the repository contains files of a pattern. One template can then serve repositories of different technologies; steps that do not apply are shown as not applicable, not as passed. | 1 |
| TPL-18 | The standard templates shall use one documented stage vocabulary. Customers adapt them by configuration and by adding steps at documented extension points, so that a new version of a standard template can be taken over without redoing the changes. | 1 |
| TPL-19 | A template shall name the project's environments in delivery order and, per technology, the deployment owner: Cloud ALM or ECF. | 1 |
| TPL-20 | For technologies owned by ECF, the template shall map a feature status to an environment and to the pipeline that deploys to it, with its parameters, and shall define the Cloud ALM write-back on success and on failure. For an environment that has no status of its own, such as pre-production, the template names a tag or custom field instead (D22). | 1 |
| TPL-21 | For technologies owned by Cloud ALM, the template shall define which feature status counts as reached for which environment, for display and for closing the run. | 1 |
| TPL-24 | A template shall route a run by the solution approach of REQ-07: to the development stages, to the configuration stages (7.15), or to its end with a hand-over. | M1 development and hand-over; 1 configuration stages |
| TPL-22 | A template shall be able to place every agent step in the CI runner. | L |
| TPL-23 | Parallel stages, dependencies between work items, and graphical template modelling. | L |
| TPL-25 | A library of knowledge files that several templates name instead of each carrying its own copy: guidelines, check rules, procedures for agents. From the template repository or from another repository at a named commit. The files give instructions only; what an agent may read or change stays with the step (D59). | L |
| TPL-26 | A new template version can be tried before it is activated: it is run on a fixed set of reference requirements in a sandbox, several times, and compared with the active version by the measures of UI-20. One thing is changed at a time (D59). | L |
| TPL-27 | ECF shall report how ready a project is for the factory, before a template is activated and at any time after: the layout of the repository, the manifest, the configuration of the offline checks, unit tests, the check variant of the system, a sandbox, the transport layer, the protection of the governing branch, the guidelines for the agents. For each point what is there, what is missing and what it is needed for; in levels, so that a project sees its next step (D60). | L, candidate for 1 |
| TPL-28 | A template shall be able to start at intervals instead of on a change of a work item, for work that looks at a whole: for example the system's checks over a package. What it finds it writes to Cloud ALM as work items; it changes no code itself (D60). | L |

### 7.3 Runs and orchestration

| ID | Requirement | Rel. |
| --- | --- | --- |
| RUN-01 | ECF shall start a run when a trigger matches, and shall keep at most one active run per work item and template. | M1 |
| RUN-02 | A run shall survive restarts of ECF and waiting times of days at a human gate. | M1 |
| RUN-03 | ECF shall record every step with start, end, actor, inputs, result, artifacts and cost. | M1 |
| RUN-04 | The people whose turn it is shall be able to pause, resume and cancel a run, and retry a failed step: requirement engineers while the run works on the requirement alone, developers from the first stage that leaves it (D61). | M1 |
| RUN-05 | If the work item changes in a way that invalidates earlier stages (for example the requirement text after its review), ECF shall mark the run as outdated and act as the template defines: continue, return to a stage, or stop. The template names the fields whose change outdates which stage. | 1 |
| RUN-06 | ECF shall notify the people named in the template when a decision is due, a run fails or a time limit expires. Channels: email and links in Cloud ALM comments in release 1; chat tools later. | 1 |
| RUN-07 | A run shall link all objects that belong together: work items, branch, pull request, commits, pipeline runs, transports, documents. | M1 |
| RUN-08 | A run shall have two phases. The delivery phase ends when the last stage of the template is complete. A run that has a feature then stays in the tracking phase until the feature reaches the final status the template names or is withdrawn; in tracking, ECF acts only where it is the deployment owner. A run without a feature ends with its delivery phase. | 1 |
| RUN-09 | When one feature contains changes of several technologies with different deployment owners, the run shall show the status per technology and environment and shall flag when they diverge, for example ABAP in production while the related non-SAP part is still in quality. | 1 |
| RUN-10 | Steps shall pass named, typed values to later steps through the run context, for example commit id, pull request number, transport request, build version, sandbox identifier. The values are declared in the step definition (STEP-01), recorded with the run, and never contain secrets. | M1 |
| RUN-11 | Starting a stage in which an agent generates a design or code shall be limited to the role the template names for it. Where a change in Cloud ALM leads to such a stage, ECF cannot read who made the change; the stage then starts only when ECF knows the assignee of the work item with that role, or when a person with that role starts it in ECF (D40). | M1 |
| RUN-12 | A person shall be able to ask the agent for a change by a comment in the channel of the current gate: in the pull request or in the ECF UI in release 1, in Cloud ALM later. Only a person who may start generation (RUN-11) can request it; comments of others are not acted on. Such a request counts as a rework iteration, is recorded with its author, and leads to a new review. | M1 pull request; 1 ECF UI |
| RUN-13 | ECF shall warn when an open run changes files or ABAP objects that another open run, or a transport request of someone else, also contains, and shall name the other run or transport. ECF shall refuse to deploy an object to a system while another open run has deployed a different version of the same object there. | M1 for deployments to a system (D49); 1 the warnings |
| RUN-14 | When the driving work item is deleted, withdrawn or moved to another project, ECF shall stop the run, say why, and leave in place what the run created. | 1 |
| RUN-15 | When a pull request of a run is closed without merging, ECF shall treat the stage as rejected and act as the template defines. | 1 |
| RUN-16 | ECF shall check its credentials for Cloud ALM, git and agents ahead of their expiry and warn the system admin. When a credential is refused, the affected runs shall pause, not fail. | 1 |

### 7.4 Requirement review

| ID | Requirement | Rel. |
| --- | --- | --- |
| REQ-01 | ECF shall review a requirement for clarity, completeness, testable acceptance criteria, contradictions and duplicates within the project. | M1 |
| REQ-02 | ECF shall assess feasibility against the target landscape: fit to standard, clean core level of the likely solution, affected objects and interfaces, available released APIs, rough effort class, risks. The system context comes from the system context document (TEC-08) and the repository. | M1 |
| REQ-03 | The result shall be structured: verdict (ready, needs clarification, not feasible), findings with severity, open questions to the requirement owner, assumptions made. | M1 |
| REQ-04 | The review criteria shall be configurable per template and may reference project guidelines stored in git or in Cloud ALM documents (AI-07). | M1 |
| REQ-05 | The requirement owner shall be able to answer open questions and request a new review; ECF shall show what changed between reviews. | 1 |
| REQ-06 | ECF shall publish the result where the template says, by default as a task comment with a link to the full report. | M1 |
| REQ-07 | Before anything is designed, the review shall determine the solution approach and give its reasons: covered by SAP standard as it is; covered by configuration; extension within the standard's extension points; custom development; not feasible. It shall prefer the earlier of these where the requirement allows it, name the standard function or configuration area it means, and say what a person has to confirm. | M1 |
| REQ-08 | ECF shall record the approach on the requirement in Cloud ALM: in the activity entry, and in Cloud ALM's own classification of the requirement (fit, gap and the others it offers) where the template names that field. | M1 activity entry; 1 classification field |
| REQ-09 | ECF shall be able to draft a requirement from rough notes: the problem, who has it, the wished result, acceptance criteria, and as open questions what the notes do not say. Each statement of the draft shows the note it rests on, or that it is an assumption. It names similar requirements of the project. A requirement engineer corrects the draft and confirms it; only then does ECF create the requirement in Cloud ALM, marked as drafted by AI (GOV-07). It never rewrites a requirement a person wrote (VIS-15), and the draft passes the same review as any other (D66). | L |
| REQ-10 | The list of requirements shall be able to show and sort by business value and effort, so that people see what to take up first. The effort is the class from the review (REQ-02), marked as an estimate; the value is stated by a person, in a field of Cloud ALM the template names, and is never guessed by an agent. Where value or order is calculated, the formula is part of the template and shown beside the result, so that anyone can follow it. A requirement without one of the two is shown as not rated. ECF orders the list and decides nothing (D66). | L |
| REQ-11 | A requirement engineer shall be able to send open questions of a review or a draft (REQ-03, REQ-09) to named people who otherwise do not work in ECF, for example a key user. They sign in through the customer's identity provider, see only the questions and the text they concern, and answer in a form; ECF reminds them. The answers are kept with name and time, contradicting answers are shown side by side, and the requirement engineer decides what enters the requirement (D66). | L |

### 7.5 Solution proposal and review

| ID | Requirement | Rel. |
| --- | --- | --- |
| SOL-01 | ECF shall draft a technical design from an approved requirement when the template asks for generation: affected and new objects, data model, interfaces, authorisations, test approach, alternatives considered, open points. | M1 |
| SOL-02 | ECF shall review a technical design, AI-written or human-written, against the requirement, project guidelines, clean core rules and the existing code base. | 1 |
| SOL-03 | When the design is stored in git, it shall be proposed as a pull request: reviewers comment on single lines, the approval is the approval of the pull request, and merging makes it the approved design that later stages refer to by revision. The standard templates use this form. | M1 |
| SOL-04 | The design shall be stored where the template says. For Cloud ALM documents ECF shall create a new document per revision, link it to the work item, and mark earlier revisions as superseded by a tag. | 1 |
| SOL-05 | The standard templates shall keep the design in git (SOL-03) and publish each approved revision to Cloud ALM as a document (SOL-04), because Cloud ALM documents cannot be edited through the API. | 1 |
| SOL-06 | ECF shall be able to create the Cloud ALM objects that follow from an approved design: feature, user stories, library entries (developments, interfaces), each linked to the requirement. | M1 feature; 1 other objects |
| SOL-07 | A human-written design that exists as a Cloud ALM document shall be readable as input, with a warning when the document contains images that the API does not return. | 1 |
| SOL-08 | For a requirement that is too large for one change, the design shall be able to propose a split into user stories of the requirement in Cloud ALM, each small enough for a run of its own. People approve the split with the design; ECF creates the user stories (SOL-06) and runs them one by one or as the template says. Whether the split is into user stories or into features is to be decided (D60). | L, to be considered |
| SOL-09 | Before a design proposes something new, ECF shall look for what other projects of the installation have already built through ECF, and the design shall say what it reuses or why it does not. The search uses a catalogue ECF derives from approved designs and delivered features: purpose, objects, repository, system, owner. A project appears in it only when a system admin releases it for this, since people see only the projects they reach (D63) (D66). | L |
| SOL-10 | For a requirement with a user interface, ECF shall be able to draft a clickable prototype with sample data in standard UI5 controls, before the design is approved. It is opened from the run, connects to no system, is marked as a prototype and is never deployed as the product. What people say about it goes into the requirement or the design; the approved version is kept with the design as a reference for generation and review (D66). | L |

### 7.6 Code generation and evaluation

| ID | Requirement | Rel. |
| --- | --- | --- |
| COD-01 | Generation shall happen on a branch of the work item, as files in git, and lead to a pull request. An agent shall never write to a protected branch. | M1 |
| COD-02 | Generation shall run in a bounded loop with real check results as feedback (lint, tests, and system checks where the template provides a target), until the checks pass or the iteration limit is reached. | M1 |
| COD-03 | ECF shall evaluate code regardless of who wrote it. Human-written pull requests shall pass the same gates. | M1 |
| COD-04 | AI code review shall check the diff against the requirement's acceptance criteria and the approved design, and report findings with file, line, severity and a suggested fix. It shall say for each acceptance criterion whether the change meets it, and it shall never change the code itself (D48). | M1 |
| COD-05 | Check steps shall run the checks of the technology adapter (7.8) and collect the results in one common format. | M1 |
| COD-06 | The template decides which checks form which gate (D8). ECF shall support three targets: offline in the CI runner, sandbox, development system. By default a revision that no person has approved goes to a sandbox only; writing it into the development system is possible only where the template allows it explicitly, and ECF shows that setting when the template is activated and in every run that uses it (D34). | M1 offline and development system; 1 sandbox |
| COD-07 | When a sandbox is used, ECF shall deploy the branch to it, run the system checks, and restore the sandbox afterwards. Supported kinds: a permanent sandbox restored to its last good revision (DEP-10), and for BTP ABAP Environment a throwaway system created for the run and deleted afterwards. | 1 permanent, L throwaway |
| COD-08 | A gate shall state clearly which checks did not run. A check that was unavailable or failed to execute is never counted as passed. | M1 |
| COD-09 | ECF shall produce an evidence summary per run: requirement, design revision, diff, check results, review findings and their resolution, approvals. | 1 |
| COD-10 | ECF shall label AI-written commits and pull requests as such and name the accountable person. | M1 |
| COD-11 | System checks shall run on a selectable scope: by default the objects changed by the work item, optionally their package, the whole repository, or objects that use the changed ones. The scope used is part of the result. | M1 |
| COD-12 | Check results shall be read and written in standard formats (Checkstyle, JUnit XML, SARIF) besides the common ECF format, so that the git provider can show them natively and customer tools can deliver results without an adapter. The blocking severity is set per gate (TPL-10). | 1 |
| COD-13 | Every check result shall carry a record that locates it at its origin: tool, instance, identifiers, direct link. The evidence summary (COD-09) shall also be available as Markdown for pull requests and Cloud ALM. | 1 |
| COD-14 | Security, licence and dependency scans shall be possible as optional check steps: in release 1 by running a customer-defined tool and reading its result in a standard format; dedicated integrations later. | 1 generic, L dedicated |
| COD-15 | The AI code review shall check each of its findings in a second pass before it publishes it, and say so. For a commit after a review it shall review what changed since, and say which earlier findings are settled and which stand. A template shall be able to name paths the review leaves out, which the review then lists as not reviewed (D60). | L, candidate for 1 |
| COD-16 | Before ECF commits what an agent wrote, it shall scan the content for secrets: keys, tokens, passwords, connection strings. A change with a finding is refused as a whole and kept as evidence, without the secret in the reason (D60). | L, candidate for 1 |
| COD-17 | A check step shall be able to try what was built in the sandbox against the acceptance criteria: call a service or a released class with stated inputs and compare the answers. The calls and answers are kept as evidence in the run. A criterion without such a check is reported as not checked (D60). | L |
| COD-18 | When a feature is set to "Successfully Tested" in Cloud ALM, ECF shall check what is about to move on: read the transport requests of the feature, read what they contain from the system through ARC-1, check that content against the requirement and the approved design, and run the checks for code quality on it, the ATC among them. It shall do so also for code that never was in git. The result is shown with the feature (D65). | 1 |

### 7.7 Git and CI

| ID | Requirement | Rel. |
| --- | --- | --- |
| GIT-01 | All code and, where configured, designs and templates shall be stored in git repositories owned by the customer. | M1 |
| GIT-02 | ECF shall access git and CI only through a git provider adapter with a defined minimum: read file, create branch, compare two refs, create/read/merge pull request, list changed files, comment on a pull request, set and read commit status, trigger a pipeline with parameters, read a pipeline run, verify and normalise webhooks, report capabilities. | M1 |
| GIT-03 | Capabilities beyond the minimum shall be optional and reported by the adapter: check runs with annotations, deployments and environments, native approval rules, run id returned on trigger, app identity. ECF shall work without them, for example by passing a correlation id to find a triggered run. | 1 |
| GIT-04 | Release 1 shall deliver the adapter for GitHub (cloud and Enterprise Server). | M1 GitHub cloud; 1 Enterprise Server |
| GIT-05 | ECF shall provide its CI steps as one portable container image called from a thin pipeline definition per provider, so that the same step runs on every supported CI system (7.13). ECF shall not depend on Project Piper and contains none of its code (D18). | M1 |
| GIT-06 | ECF shall trigger pipelines on Cloud ALM transitions as defined in the template (TPL-13) and pass work item id, run id and template parameters. | M1 |
| GIT-07 | ECF shall receive pipeline results through webhook or callback and shall also be able to poll for them. | M1 |
| GIT-08 | The repository layout shall be configurable per Cloud ALM project (D21), with one repository for the whole project as the standard (D28). What a layout may contain depends on the deployment adapter: with the ARC-1 adapter a repository may hold any number of ABAP packages; with the abapGit adapter it holds one root package with its sub-packages (F22). ECF shall check a configured layout against the adapters of the project and reject one they cannot serve. Where a work item changes several repositories, each gets its own branch and pull request within one run. | M1 |
| GIT-09 | An ABAP repository shall contain a manifest that maps each folder to its package, and says per role of a system (sandbox, development) in which software component and transport layer the packages are that ECF creates there. Each package folder shall be a complete abapGit tree in itself, with abapGit's metadata files (D36), so that it can later be pulled by abapGit or split off without restructuring. ECF shall refuse to write an object whose folder the manifest does not map. | M1 |
| GIT-10 | Branch and commit naming shall include the Cloud ALM display id of the work item. | M1 |
| GIT-11 | Commits made within a run shall carry labelled lines in the commit message for the Cloud ALM display id, the ECF run and, once known, the transport request. ECF shall be able to rebuild the links of a run from the git log alone, and shall recognise these labels in commits written by people. | M1 |
| GIT-12 | ECF shall respect the provider's branch protection and never bypass it. | M1 |
| GIT-13 | ECF shall verify, when a template is activated for a repository and again before a generation step, that the target branch is protected and that the checks the template relies on are mandatory there. If not, ECF shall refuse to generate and say what is missing. Where a provider cannot report this, ECF shall say that it could not verify it. | M1 |
| GIT-14 | Adapters for Forgejo and GitLab. Further providers (Azure DevOps, Bitbucket) on demand. | L |
| GIT-15 | Starting a run from git without a Cloud ALM work item, for example from a pull request for a patch, and linking it to a defect or other work item afterwards (D16). | L |

### 7.8 Technology adapters

A technology adapter contributes: recognised file types, offline checks, tests, system checks,
relevance rules for the diff view, and context for agents.

| ID | Requirement | Rel. |
| --- | --- | --- |
| TEC-01 | **ABAP.** Repository format: complete abapGit format including its metadata files (D36), with the manifest of GIT-09, for on-premise, private cloud and BTP ABAP Environment. Offline: abaplint with the project's configuration, ABAP cleaner, unit tests in the transpiler where the code allows. System: syntax check, activation, ATC, ABAP Unit with coverage. Scope: ABAP Cloud (RAP, CDS, classes, interfaces) and classic objects, as far as the deployment adapter in use can write them (DEP-04). | M1 |
| TEC-02 | **BTP ABAP Environment** in particular: ABAP Cloud objects only; one software component has one structure package, which the manifest reflects. Software component pull cannot bring in code authored in git (F11), so the ARC-1 adapter is used; an abapGit adapter there depends on S3. | 1 |
| TEC-03 | **CAP** (Node.js and Java): `cds lint`, build, unit and integration tests; deployment to a development space. | 1 |
| TEC-04 | **UI5/Fiori**: UI5 linter, build, unit and integration tests; deployment to Cloud Foundry or the ABAP repository. | 1 |
| TEC-05 | **Generic code**: build, lint and test commands defined by the project; results mapped to the common format. | 1 |
| TEC-06 | ECF shall detect differences between git and the SAP system (changes made directly in the system, SAP Notes) and report them before deploying. In M1 the AI code review does this for the objects a change touches (D48). | M1 for the objects of a reviewed change; 1 (report), L (reconcile) |
| TEC-07 | New technology adapters shall be addable without changing the ECF core. | 1 |
| TEC-08 | For every target SAP system ECF shall keep a system context document in the repository: release, installed components, available features, constraints such as the ABAP language version in force. It is produced through the CI runner, refreshed on request and on a schedule, and given to agents as grounding (REQ-02, AI-07). | M1 |
| TEC-09 | **ABAP via gCTS** as repository format and transport path. | L |
| TEC-10 | **SAP Integration Suite**: synchronise integration flows between tenant and git through the design-time API, rule checks on the files, script unit tests, and a readable comparison of flow models and mappings. | L |
| TEC-11 | **S/4HANA Cloud Public Edition** developer extensibility, after a feasibility spike. | L |

### 7.9 Deployment adapters

| ID | Requirement | Rel. |
| --- | --- | --- |
| DEP-01 | Code shall reach an SAP system only through a deployment adapter. For ABAP the adapter runs in the ECF backend and calls the ARC-1 server the customer operates; ECF holds a key for that server and no credential of the SAP system (D45). For other technologies the adapter runs in the customer's CI runner. | M1 |
| DEP-02 | ECF shall provide two ABAP deployment adapters (D7): ARC-1, and abapGit pull as the channel SAP names as endorsed, for on-premise and private cloud, and for BTP ABAP Environment if spike S3 shows a permitted way. How an abapGit pull is triggered from the CI runner differs per landscape and is settled in spikes S2 and S3. | M1 ARC-1; 1 abapGit |
| DEP-03 | The ARC-1 adapter uses the ADT interfaces of the SAP system. ECF's documentation shall say so and point to SAP's API Policy, so that each customer can judge it for themselves (D31). No separate activation step is required. | M1 |
| DEP-04 | The ARC-1 adapter shall write the objects of a revision from the abapGit-format files into the packages the manifest names (GIT-09), translating abapGit's metadata files into what ARC-1 writes: create missing packages, create and change objects, delete and rename exactly the objects that the revision deletes or renames compared with the base of its branch, never an object the run did not change, delete in an order that respects dependencies and refuse a deletion that would leave another object in the system unusable (the system itself does not refuse it, section 11.1), and activate in an order that respects dependencies. Before writing anything it shall check that every changed file is of an object type it can write, and stop with a list of those it cannot. | M1 |
| DEP-05 | An adapter shall report per object what was created, changed, activated or failed, and the transport request used. | M1 |
| DEP-06 | A deployment adapter shall bring an exact commit into the system, not "the latest". When a run spans several repositories or software components, a revision list shall name each with its revision, and the adapter shall deploy them in the stated order. | M1 |
| DEP-07 | Transport handling, by configuration (D49): either the transport request is created in Cloud ALM for the feature and ECF uses it, or ECF creates one per work item and a person assigns it to the feature in Cloud ALM, which ECF shall point out to the user. In both cases a work item keeps its request while it is open, ECF shows its number in the run and in Cloud ALM, and ECF never releases a request. | M1 |
| DEP-08 | Before deploying to the development system, ECF shall check in Cloud ALM that the work item is still in a status that allows implementation, and shall stop if it was withdrawn, closed or moved on. | M1 |
| DEP-09 | An ABAP deployment adapter shall support the targets sandbox and development system only. ECF shall not import ABAP into quality, pre-production or production; Cloud ALM does that (D11). | M1 |
| DEP-10 | A deployment adapter shall be able to restore a system to a named revision. After a failed deployment or failed system checks, ECF shall restore the last revision that passed, where the adapter supports it, and report clearly when it cannot. With the ARC-1 adapter, restoring means deploying the earlier revision, including the deletion of objects created since. | 1 sandbox, L development system |
| DEP-11 | ECF shall read the state of the transports of a feature from the SAP systems through ARC-1, read-only (D27): in the development system whether a request is modifiable or released, and in each later system of the delivery order whether it has arrived. The customer connects the systems to be asked. ECF's backend still needs no network path into the customer's network: it asks an ARC-1 instance the customer operates, or a step in the CI runner does. DEP-03 applies to this reading as well. | 1 |
| DEP-12 | CAP and UI5 deployment to a development space or system through standard tooling. | 1 |
| DEP-13 | For CAP and UI5/Fiori the template chooses the deployment owner: Cloud ALM, when the project transports them through Cloud Transport Management, or ECF pipelines. | 1 |
| DEP-14 | For technologies whose deployment owner is ECF, ECF shall trigger the deployment pipeline of the environment that matches the feature status (TPL-20) when the feature reaches that status, once per status change and revision. | 1 |
| DEP-15 | A deployment to a later environment shall use exactly the revision, and where the project builds one the build result, that passed the gates of the run. ECF shall refuse to trigger when the approved revision is not the one on the protected branch the template names for delivery. | 1 |
| DEP-16 | Deployment to production shall be triggered only by a status change that a person made in Cloud ALM, never by an agent and never by ECF's own write. ECF shall read the feature again from Cloud ALM immediately before triggering and act on that state only. It shall record who changed the status as far as Cloud ALM exposes it, and the time. | 1 |
| DEP-17 | ECF shall report the result of each deployment back: pipeline run linked on the feature, and the status set where Cloud ALM allows it through the API, for example "Ready for Production" to "Deployed". A failed deployment shall leave the status unchanged, notify the responsible people, and be retriable by a developer. | 1 |
| DEP-18 | ECF shall use the git provider's environment and deployment functions (protection rules, required reviewers, deployment records) where the adapter reports them, and work without them otherwise. | 1 |
| DEP-19 | For a repository with several root packages, ECF shall derive one mirror repository per root package that abapGit can pull, kept up to date from the project repository and never edited directly. | L |
| DEP-20 | ECF performing ABAP deployment beyond development itself (gCTS, software components, Cloud Transport Management). | L |
| DEP-21 | The unit of checking and deployment is the change of one run, not the repository. Offline checks report on, system checks run on, and deployment writes only the objects the branch changed compared with its base; the transport request of the work item contains only those objects. Nothing is deployed again when the pull request is merged. Deploying a whole repository is a separate operation that a developer starts explicitly, for filling or restoring a sandbox or setting up a system. | M1 change scope; 1 whole-repository operation |

### 7.10 User interface

| ID | Requirement | Rel. |
| --- | --- | --- |
| UI-01 | ECF shall have its own web UI, separate from Cloud ALM, built as an SAP CAP application with a Fiori UI. | M1 |
| UI-02 | ECF shall follow the visual design of Cloud ALM: SAP Fiori with the Horizon theme, in the light and dark variants Cloud ALM offers, built with the same UI framework so that controls look and behave the same. | M1 |
| UI-03 | ECF shall follow the structure of Cloud ALM: a home page with tiles per area, a header with a project selector that scopes every view, lists with filter bar and saved views, and object pages with header facts and sections. | 1 |
| UI-04 | ECF shall use Cloud ALM's vocabulary and identifiers wherever it shows Cloud ALM concepts: object type names, status and priority names with the same colours, display ids, and the names of project, scope, release, timebox, workstream, team and role. ECF shall introduce own terms only for own concepts (run, stage, gate, template, agent). | M1 |
| UI-05 | Every Cloud ALM object shown in ECF shall open in Cloud ALM with one click, and ECF shall show how current the displayed Cloud ALM data is. | M1 |
| UI-06 | ECF shall remain recognisable as a separate product: own name and icon, no SAP logos or product names as its branding, and a statement that it is not an SAP product. | M1 |
| UI-07 | Work list: runs waiting for the signed-in user's decision, with age and time limit. | M1 |
| UI-08 | Run view: stages and steps with status, actor, duration, cost, artifacts, and links to the Cloud ALM object, pull request and pipeline run. | M1 |
| UI-09 | Review view for requirement and design: source text, AI findings beside it, open questions, decision with comment. | 1 |
| UI-10 | Code view: source and side-by-side or unified diff with syntax highlighting, including ABAP and CDS. The view wraps an existing open-source editor that brings a diff view and ABAP highlighting (D37). | M1; CDS highlighting may follow in 1 |
| UI-11 | The code view shall present the most relevant changes first: business logic before generated or metadata files, files with findings before files without, with a short AI summary per file and for the whole change. The full diff stays reachable. | 1 |
| UI-12 | Findings from checks and AI review shall be shown at the affected line, with their resolution state. | M1 |
| UI-13 | Diff between two iterations of the same pull request, and between two revisions of a design. | 1 |
| UI-14 | Template management: list the templates loaded from git, view, validate, activate, assign, compare versions. Templates are edited in their git repository (D20). | 1 |
| UI-15 | Administration: connections, adapters, roles, secrets references, budgets, kill switch. | 1 |
| UI-16 | Audit view: complete read-only history of a run, exportable. | 1 |
| UI-17 | Deep links from Cloud ALM comments and pull requests into the matching ECF view. | M1 |
| UI-18 | Deployment view per run and per feature: environments in delivery order, status per technology, deployment owner, transports or pipeline runs behind each entry, time of each change, and divergence warnings (RUN-09). | 1 |
| UI-19 | Overview across features of a project: which feature is in which environment, filterable by release, status and technology. | 1 |
| UI-20 | Measures of the factory, per template and template version: cost per completed run, rework rounds per stage, the share of code reviews and system checks that pass the first time, how long runs wait for people, findings by category, lead time per stage, runs stopped or abandoned. From what ECF records of its runs anyway; no second store (D59). | L |
| UI-21 | Guided, form-based template editor that writes to the template repository. | L |
| UI-22 | A chat interface as a further way to work with ECF: to ask about work items and runs, and to do what the role allows, in conversation. To be considered for later stages (D59); roles, gates and the audit record hold as in the other views. | L, to be considered |

### 7.11 AI agents

| ID | Requirement | Rel. |
| --- | --- | --- |
| AI-01 | An agent step shall be defined independently of the agent product: task description, inputs, permitted tools, a result schema, limits for time, iterations and cost. | M1 |
| AI-02 | Agent products shall be connected through agent adapters. An adapter starts the agent without user interaction, passes the task, and returns a result that ECF validates against the schema. An invalid result is a failed step. | M1 |
| AI-03 | Release 1 shall deliver the reference adapter, Claude Code in headless mode (D19), and document how to build others. ECF shall provide a conformance test set that an adapter must pass to be listed as supported. The set includes requirements, designs and diffs with known defects, and ECF reports per adapter how many of them its reviews find. | M1 adapter; 1 conformance tests |
| AI-04 | The model endpoint of an adapter shall be configurable, so that customers can use a gateway such as SAP AI Core generative AI hub or a cloud provider's regional endpoint. | M1 |
| AI-05 | Text-only steps and reviews run in the ECF backend, where a step may read an SAP system through ARC-1 (D44) and the AI code review reads the repository through tools of ECF (D47). Agent steps that write to a working copy of a repository run in the CI runner and reach no SAP system. Deployment and system checks run in the backend without an agent (D9, D45). | M1 |
| AI-06 | Agents shall receive only the access a step needs: read-only repository access for reviews, write access to the work item's branch for generation, no access to secrets of other steps. Where the CI system allows it, an agent step shall reach only the network hosts its step definition names. | M1 |
| AI-07 | Project knowledge for agents (guidelines, naming rules, architecture notes, review checklists) shall live in git or in Cloud ALM, and be referenced by the template. From git it is read from the protected branch. A Cloud ALM document counts as project knowledge only when the process admin names it; a document merely linked to a work item is material. A named document is handed to the agent as a guideline to check against and stays untrusted text (CALM-14): it cannot change the agent's role or the form of its answer, which stay in git. ECF records which version of each document a step read. Known difference: a file in git changes through an approved pull request, a Cloud ALM document when someone with the right to edit it saves it (changed on 2026-12-05). | M1 |
| AI-08 | ECF shall record per agent step: agent product and version, model identifier, endpoint, instructions, a hash and reference of the inputs, the result, token usage and cost. | M1 |
| AI-09 | ECF shall treat work item text, documents, repository content and comments in pull requests as untrusted data for agents: such content shall not be able to change an agent's permissions or targets, and results that are written to Cloud ALM or git pass the checks of CALM-10 and the gates of the template. | M1 |
| AI-10 | A system admin shall be able to restrict which agent products, models and model endpoints may be used, per installation and per project. | 1 |
| AI-11 | ECF shall enforce cost and time budgets per step, run and project, and offer a kill switch that stops all agent activity and every deployment ECF would trigger. A cost limit is kept by ECF, since the model interfaces offer none in money: for a step that is one request, by computing the highest possible cost before the request is sent; for an agent in the CI runner, by the budget, turn and time limits of the agent product. ECF refuses a cost limit it cannot keep (D41). | M1 limits per step and kill switch; 1 budgets per run and project |
| AI-12 | A reviewing agent shall be independent of the generating agent: a separate execution with a fresh context that receives the requirement, the approved design and the diff, and nothing of the generator's reasoning. The template may require a different agent product or model for the review. | M1 |
| AI-13 | The roles agents take (for example architect, developer, reviewer) shall be defined as text in a repository and referenced by the template, so that a developer's local agent session and the factory work from the same definitions. | M1 |
| AI-14 | Agents run by the factory shall use credentials of the organisation (API key or cloud provider identity), not with a person's subscription. ECF shall state per agent adapter which licence conditions apply to automated use. | M1 |
| AI-15 | Every agent adapter shall declare what it can do: step types (text-only, repository), enforcement of the result schema, reporting of cost, an identity that is not a person's, control of permitted tools. Template validation (TPL-14) shall reject a step assigned to an adapter that lacks a capability the step needs. | 1 |
| AI-16 | Where an agent product does not enforce the result schema, the adapter shall state the schema in the task, validate the answer, ask again a bounded number of times, and fail the step if the answer stays invalid. Where a product reports no cost, ECF shall show the cost as unknown and limit the step by time and iterations. | 1 |
| AI-17 | A second agent adapter for both step types, with GitHub Copilot CLI as the candidate (D19). On CI systems other than GitHub Actions it shall be offered only with credentials that satisfy AI-14. | 1, after the first milestone |
| AI-18 | ECF shall provide an adapter for agents that offer the Agent2Agent protocol, for text-only steps, tolerant of protocol versions 0.3 and 1.0. ECF's own step definition (AI-01) stays the internal contract; the protocol is one way to reach an agent. | L (D23) |
| AI-19 | Through AI-18, ECF shall support agents that customers build in Joule Studio, reached through SAP's Agent Gateway: find the agents offered to ECF, let a template assign one to a text-only step, pass the work item text and context in the request, and treat the answer as in AI-16. | L (D23) |
| AI-20 | Because a Joule Studio agent is invoked as a named user and acts with that user's SAP authorisations, the template shall define whose identity is used, by default the person who started the stage. ECF shall obtain that person's consent through their sign-in, record the identity with the step, and never use one person's identity for another person's request. | L (D23) |
| AI-21 | ECF shall offer an MCP server through which developers' AI tools can read from ECF: the work items of a run with their context, the approved design, findings, check results and run status. Read-only at first; access follows the user's ECF authorisations. | L |
| AI-22 | An agent step shall be able to end with open questions instead of an assumption or a failure. The run then waits; a person answers in Cloud ALM or in the pull request; the same step goes on with the answer, and question and answer are part of the record of the run (D59). | L |
| AI-23 | Where agents' work is rejected for the same reason again and again, ECF shall propose an addition to the guidelines of the project as a pull request to the template repository, with the runs it rests on. People review and merge it; nothing changes without them. Builds on UI-20 and TPL-26 (D59). | L |
| AI-24 | A template shall name for an agent step a level of capability, for example light, standard or strong, instead of a model. A system admin maps each level to an agent product, model and endpoint in one place, within what AI-10 allows, so that a new model needs no change to the templates and simple steps can use a cheaper one. A run records the level and the model that was used (AI-08) (D66). | L |

### 7.12 Governance and audit

| ID | Requirement | Rel. |
| --- | --- | --- |
| GOV-01 | Every decision at a gate shall be recorded with person, time, the exact artifact revision decided on, and comment, whichever channel was used. | M1 |
| GOV-02 | ECF shall enforce separation of duties as configured: the approver of a gate differs from the requester, and from the person who started the agent step being approved. A setting of the process template per approval, strict when the template does not say (D61). | 1 |
| GOV-03 | An agent shall not approve a gate, merge a pull request, release a transport or change a template. | M1 |
| GOV-04 | Every AI-authored change shall have a named accountable person. | M1 |
| GOV-05 | The audit record shall be append-only for all roles, retained for a configurable period, and exportable in a documented format. | M1 record; 1 retention and export |
| GOV-06 | ECF shall show which template version, agent versions and models produced each artifact. | 1 |
| GOV-07 | ECF shall mark AI-generated text as such wherever it publishes it (Cloud ALM, pull requests, documents). | M1 |
| GOV-08 | Forwarding of audit events to an external log or GRC system. | L |
| GOV-09 | The files that govern a run shall be taken from the protected branch, not from the branch the run works on: the manifest, the pipeline definitions of the git provider, check configuration, agent role texts, project knowledge the template refers to, and templates. A change to one of them shall not take effect in the run that makes it, shall be shown separately in the review, and needs the approval of the role the template names for it. | M1 |
| GOV-10 | A gate whose passing leads to an approval written to Cloud ALM, a merge or a deployment shall contain a human approval. | M1 |
| GOV-11 | ECF shall know who took a decision in every channel. In the ECF UI: from the sign-in. In a pull request: by mapping the git account to an ECF user, through a verified email address or a mapping a system admin maintains; a review by an account that is not mapped does not count. In Cloud ALM: a status change counts as a decision only where ECF can read who made it (S9); until then a template shall not use that channel for a gate that GOV-10 covers. | M1 pull request; 1 other channels |
| GOV-12 | A human approval is bound to the exact revision it was given for; a later commit on the branch voids it. A pull request is merged by a person, or by the git provider's own rule once the required approvals exist, never by an agent step. The revision delivered to the development system is the approved one. | M1 |
| GOV-13 | An installation shall be able to set limits no template can exceed: a cost budget per project and month, after which no new agent step starts until a system admin raises it or the month ends; and rules for templates, for example that nothing reaches the development system without a person's approval. Template validation refuses a template that breaks such a rule (D60). | L, candidate for 1 |

### 7.13 CI step runner

The step runner is the part of ECF that executes inside the customer's CI system (GIT-05). Its
design follows Project Piper (4.1, P1 to P5).

| ID | Requirement | Rel. |
| --- | --- | --- |
| STEP-01 | Every step shall have a machine-readable definition: purpose, parameters with type, default and the configuration levels they may be set on, secrets it needs, values it reads from and writes to the run context, result files, and the container it runs in. Documentation, parameter validation and template validation (TPL-14) shall be derived from this one definition. | M1 |
| STEP-02 | The step runner shall detect the CI system it runs in and obtain run metadata (run link, branch, pull request, commit, triggering user) through one internal interface. It shall also run outside any CI system, so that a developer can execute a step locally with the same result. | M1 |
| STEP-03 | A step shall be callable on its own, without ECF's backend being reachable, and report its result as files and exit status. Reporting back to ECF is a separate, retriable action. | M1 |
| STEP-04 | A step shall receive secrets only from the CI system's secret store, shall never write them to logs, results or the run context, and shall mask them in output. | M1 |
| STEP-05 | Steps shall be versioned together with the container image. A run records the image version of every step; a template may pin a version. | M1 |
| STEP-06 | The built-in steps shall be: checkout and manifest, offline checks per technology, deploy and restore through a deployment adapter, system checks, agent step, publish results. Everything else is a customer-defined command step with a declared result format. | M1 |
| STEP-07 | Fetching secrets from an external secret manager the customer configures. | L |

### 7.14 Visibility in Cloud ALM

Cloud ALM is where most project members look. This section defines what they find there about
ECF's work. It builds on what the Cloud ALM interfaces allow (F20).

| ID | Requirement | Rel. |
| --- | --- | --- |
| VIS-01 | Every object ECF creates in Cloud ALM shall carry a link back to ECF, to the view of the run and artifact it came from: tasks of all types, features, documents and library entries. The link shall be created together with the object where the interface allows it, so that no ECF-created object exists without it. | M1 |
| VIS-02 | Every existing Cloud ALM object a run works on shall receive the link to its run when the run starts. ECF shall not add the same link twice. | M1 |
| VIS-03 | Features shall additionally carry the ECF run id as an external reference, so that the relation can be read by machines and survives a renamed link. | M1 |
| VIS-04 | Objects created by ECF shall be recognisable as such in Cloud ALM without opening them, by a tag where the object type allows tags, and in the object itself by a line naming the agent, the run and the accountable person (CALM-12, GOV-07). | M1 |
| VIS-05 | After every stage of a run ECF shall write an activity entry to the driving work item: what was done, by which actor (agent product and model, or person), the result, the main findings in short, what happens next and who is asked to act, and the link to the details. On tasks this is a comment. For features, ECF writes no activity entry into Cloud ALM as long as its interface offers no comments on features; the activity is kept in ECF and reached through the link on the feature (D26). Once the interface offers them, the entry is a feature comment (VIS-06). | M1 |
| VIS-06 | ECF shall find out per tenant, from the service metadata, whether comments on features can be written through the interface, and use them as soon as they can, without a change to the templates. From then on activity entries and the status entry (VIS-09) of a feature are feature comments. For runs still open at that moment ECF shall be able to publish the earlier entries as feature comments (VIS-16). | 1 |
| VIS-07 | An activity entry shall be understandable on its own, for a reader who has no access to ECF: it states the substance, not only a link. | M1 |
| VIS-08 | Rework loops shall not flood Cloud ALM: one entry per stage, with the iterations summarised in it. The template may raise or lower the level of detail. | M1 |
| VIS-09 | On tasks ECF shall keep one status entry up to date that shows the current stage, the pending decision and who it waits for, and the last result, so that the present state is visible without reading the history. | 1 |
| VIS-10 | The position of a run shall be visible in Cloud ALM lists and usable in its filters: through the mapped status (TPL-11), and on tasks through tags and custom fields named in the template. On features, through the mapped status only, because feature tags cannot be written (F20). | 1 |
| VIS-11 | Full results shall be publishable as Cloud ALM documents linked to the work item: requirement review report, technical design, evidence summary. A new revision is a new document; ECF marks the earlier one as superseded by a tag (SOL-04). | 1 |
| VIS-12 | Where the template asks for it, ECF shall represent agent work as work items: one task or sub-task per agent stage under the requirement or assigned to the feature, assigned to the accountable person, with status, dates and result, so that agent work appears in Cloud ALM's task lists, boards and analytics. | 1 |
| VIS-13 | The template shall choose a visibility level: links and status only; standard (plus activity entries, the status entry, tags, reports as documents); detailed (plus work items per agent stage). The standard templates use the standard level (D25). | 1 |
| VIS-14 | ECF shall register itself on each connected Cloud ALM project as an external integration item that links to the project's overview in ECF. | 1 |
| VIS-15 | ECF shall change in Cloud ALM only the fields a template names (status, approval state, custom fields) and the comments, links, tags and documents it created itself. It shall never change or remove text written by people; it writes the description of a feature only for features it created. | M1 |
| VIS-16 | When a write to Cloud ALM fails, the run shall continue or stop as the template defines; ECF shall retry, list what is not yet visible in Cloud ALM, and be able to publish the record of a run again without creating duplicates. | 1 |
| VIS-17 | ECF shall not write secrets, full prompts, raw logs or complete source files to Cloud ALM. Short excerpts are allowed where a finding needs them. | M1 |
| VIS-18 | Links into ECF shall be permanent `https` addresses. A Cloud ALM user without access to ECF shall get a page that says what the link points to and how to obtain access. | M1 links; 1 page for users without access |
| VIS-19 | When a run is cancelled or its work item withdrawn, ECF shall say so in the status entry and close the work items it created for agent stages. | 1 |
| VIS-20 | Texts that ECF writes into Cloud ALM (comments, documents, link names) shall follow one fixed, documented layout per kind. | M1 |
| VIS-21 | Publishing results of AI-run tests as test executions in Cloud ALM test management. | L |

### 7.15 Configuration instead of code

For requirements that SAP standard covers through configuration (D38). Configuration is not kept in
git; its evidence is the approved proposal, the transport request and what was read from the system.

| ID | Requirement | Rel. |
| --- | --- | --- |
| CFG-01 | For a requirement to be met by configuration, ECF shall draft a configuration proposal: the settings to make, where they are made, their values, the organisational units affected, dependencies, test steps, and what it could not determine. | 1 |
| CFG-02 | The proposal shall be stored where the template says, by default as a Cloud ALM library entry for configuration linked to the requirement, and shall pass a human gate like a design. | 1 |
| CFG-03 | ECF shall ground the proposal in the present configuration of the system by reading configuration tables, read-only, through ARC-1 in the CI runner. Only tables on a list the customer maintains may be read, and the proposal states what was read. | 1 |
| CFG-04 | The configuration is made by a person in the system. ECF shall create the work item for it with the approved proposal and, where the template asks for it, a customizing transport request. | 1 |
| CFG-05 | When the person reports completion, ECF shall read the settings again, compare them with the approved proposal, and report every difference. A setting it cannot read is reported as not verified, never as correct. | 1 |
| CFG-06 | ECF writing configuration itself, where an interface exists for it. | L |

## 8. Non-functional requirements

| ID | Requirement | Rel. |
| --- | --- | --- |
| NFR-01 Security | Users sign in through the customer's identity provider, by the mechanisms of NFR-02. Authorisation is role-based (viewer, requirement engineer, developer, reviewer, process admin, system admin, auditor; D61) and can be limited per Cloud ALM project; on BTP the roles are role collections, outside BTP they are mapped from claims of the token or assigned in ECF. Because ECF reads Cloud ALM with a technical user, it shall not show a person content of a Cloud ALM project that person has no access to in ECF; access per project is derived from the Cloud ALM project team, matched by email without regard to case, refreshed at least once an hour, and can be overridden by a system admin in both directions (D30). A person whose email matches no team member sees no project until access is granted by hand. | M1 roles; 1 project access from the team |
| NFR-02 Sign-in mechanisms | As decided in D29. The backend accepts a token on every request and checks it with the verifier configured for the installation: XSUAA on BTP, or an OpenID Connect provider outside BTP. The browser UI obtains the token through the platform's application router on BTP and by itself outside BTP. A run token for a CI runner is issued per run, limited to that run's reporting, and expires with it. API keys are long random secrets, each bound to a role and revocable; an API key cannot hold the reviewer role. With no mechanism configured ECF refuses to start, except in local development, where it answers on the local address only. Outside BTP, a local system admin account exists for the first set-up (D30); ECF asks for it to be disabled once a person with the system admin role has signed in through the identity provider, and shows a warning as long as it is active. Every decision at a gate records the identifier and email from the token (GOV-01). | M1 XSUAA on BTP; 1 other mechanisms |
| NFR-03 Secrets | ECF stores no SAP system credentials in its backend. Credentials for SAP systems live in ARC-1, which the customer operates (D45). The keys of ECF for ARC-1, one that reads and one for deployment per system, and the credentials for Cloud ALM, git and model endpoints are held in the platform's credential service, never in templates or logs. | M1 |
| NFR-04 Least privilege | Tokens for git and Cloud ALM carry the smallest scope the configured templates need; ECF reports unused scopes. | 1 |
| NFR-05 Inbound calls | Endpoints that git providers and CI runners call verify a signature, shared secret or run token, reject replays, and are limited in rate. | M1 |
| NFR-06 Data protection | ECF documents which data leaves the installation for which agent and endpoint. Sending source code or work item text to an endpoint requires that the endpoint is on the allow-list (AI-10). | 1 |
| NFR-07 Deployment | ECF runs on SAP BTP Cloud Foundry and as a container outside BTP. Features that need a BTP service have a documented alternative. | M1 BTP Cloud Foundry; 1 container |
| NFR-08 Connectivity | ECF reaches on-premise ABAP systems only through ARC-1, which the customer operates where it reaches them (D45). With ARC-1 on BTP behind the Cloud Connector, no inbound connection into the customer's network is required; with ARC-1 in the customer's network, the customer opens its address to the backend and nothing else. CI runners need no path to an SAP system for ABAP. | M1 |
| NFR-09 Reliability | Changes read from Cloud ALM and events received from git providers are processed at least once and idempotently. No trigger is lost by a restart. A failed external call is retried with backoff where repeating is safe. | M1 |
| NFR-10 Performance | A Cloud ALM change that moves the change time of its object is reflected in ECF within the reading interval, one minute by default; other changes within the interval of the full comparison (CALM-04). Reading 50 projects at the default interval shall use less than five percent of the tenant's request limit. UI pages for a run with 500 changed files open within three seconds, loading file contents on demand. | 1 |
| NFR-11 Scale | One installation handles at least 50 Cloud ALM projects, 200 concurrent runs and 20 concurrent agent steps. These figures are assumptions to be confirmed (A3). | 1 |
| NFR-12 Observability | Structured logs, health endpoint, metrics for queue length, step duration, failure rate and cost. | M1 logs; 1 metrics |
| NFR-13 Extensibility | Git provider, technology, deployment and agent adapters have documented, versioned interfaces and can be added without changing the core. | 1 |
| NFR-14 Open source | Published under Apache-2.0 (D13) with contribution guide, security policy and versioning policy. All dependencies have compatible licences. | M1 |
| NFR-15 Shared Cloud ALM client | ECF and calmcp use the same library for access to Cloud ALM (D17), so that knowledge about the behaviour of the Cloud ALM interfaces is maintained in one place. | M1 |
| NFR-16 Compatibility | ECF states which Cloud ALM API versions it was tested with and detects changes that affect it. It reads the live service metadata for this, which can be ahead of the published specification (seen on 2026-11-28: an entity set in the Features service that specification 1.0.6 does not list). | 1 |
| NFR-17 Usability | UI and the texts ECF writes into Cloud ALM, git and pull requests in English in release 1 (D24), prepared for translation. Work items written in other languages are read as they are. Accessible to the level of the Fiori guidelines, including the diff view. | M1 |
| NFR-18 Honesty of results | No result is presented as complete or passed when part of it is missing, truncated or unverified. | M1 |
| NFR-19 Upgrade | An upgrade of ECF shall not change runs in flight: they continue on their template version and the step versions they started with. | 1 |
| NFR-20 Backup and restore | ECF's database holds the only complete record of decisions. ECF shall document its backup and restore, and after a restore shall compare its state with Cloud ALM and git before it acts on any run. | 1 |
| NFR-21 Personal data | ECF shall document which personal data it holds, export it for a person on request, and delete or pseudonymise it after the retention period. Within the retention period the audit record keeps names (GOV-05). | 1 |
| NFR-22 Telemetry | ECF shall be able to send its measures and traces of runs and steps (duration, outcome, cost, waiting time; no content of work items or code) to a collector of the customer in a standard format, so that an installation is watched with the tools the customer has (D60). | L |

## 9. Release scope

| Release 1 | Later |
| --- | --- |
| Cloud ALM: tasks of all types and features as drivers; documents, comments, library entries as stores; change detection by reading at intervals; requirement approval by approval state | Webhooks; Cloud ALM workflow hooks; documents and library objects as triggers |
| Process templates as versioned text with validation; four standard templates | Parallel stages, cross-item dependencies, graphical and form-based editors |
| Requirement review, design drafting and review, code generation and evaluation, each switchable per template | All agent steps in CI runners as a template option |
| GitHub | Forgejo, GitLab, others |
| ABAP (on-premise, private cloud, BTP ABAP Environment), CAP, UI5/Fiori, generic code | Integration Suite, gCTS, S/4HANA Cloud Public Edition |
| ABAP: deployment to sandbox and development system through ARC-1 and through abapGit pull; tracking of the feature and its transports through quality, pre-production and production | ECF importing ABAP beyond development itself |
| Non-SAP code: deployment pipelines per environment triggered from the feature status, with write-back; CAP and UI5/Fiori by template choice | |
| Visibility in Cloud ALM: links back to ECF on every created and processed object, activity entries per stage and a status entry on tasks (on features once Cloud ALM offers comments), tags and custom fields, reports as documents, optional work items per agent stage | AI test results as Cloud ALM test executions |
| UI in the look, structure and vocabulary of Cloud ALM: work list, run view, review views, relevance-ordered diff, template and administration views, audit view | Dashboards, external audit forwarding, chat notifications |
| One reference agent adapter and a second one, conformance tests, configurable model endpoint | Integration with SAP Joule Studio as soon as SAP's delivery allows it: agents that customers build there take over text-only steps, reached through the Agent2Agent protocol (D23, AI-18 to AI-20); further verified agent adapters |
| | ECF's own MCP server; work that starts in git; mirror repositories for abapGit; secrets from an external secret manager |
| | Measures of the factory; questions of an agent to a person; shared knowledge for several templates; trial of a template version before activation; proposals for the guidelines from repeated rejections; a chat interface, to be considered (D59) |
| | Readiness report of a project; self-checked and incremental code review; scan for secrets before a commit; budget per project and rules above the templates (candidates for release 1, D60). Checks of behaviour in the sandbox; split of a large requirement into user stories; templates that start at intervals; telemetry to the customer's collector (D60) |
| | Requirement drafted from rough notes; requirements compared by value and effort; questions to stakeholders; reuse of what other projects have built; clickable prototype; choice of a model by level; Jira as a source of work items (D66) |

### 9.1 First milestone

Decided in D15: the first milestone works on real code. It is a thin slice through the whole
process for one technology, not a broad first stage.

The milestone is cut by requirement id in the release column of sections 7 and 8: 117 requirements
belong to it in full and 24 in part. The cut follows the table below and adds the rules that must
hold from the first day: an agent never approves or merges, text from work items and repositories is
untrusted, secrets stay in the CI system, and no result is shown as passed that did not run. The
milestone runs on SAP BTP Cloud Foundry with XSUAA sign-in, against GitHub cloud and the on-premise
ABAP system A4H (D33).

| In the first milestone | Follows within release 1 |
| --- | --- |
| Cloud ALM connection, read at intervals; requirement and feature as drivers | Other task types as drivers |
| One standard template, loaded from git: requirement review, design as pull request, code generation on a branch, offline checks, independent AI code review; the requirement is approved in Cloud ALM, the design and the code in the pull request | Further standard templates; approvals in the ECF UI and by Cloud ALM status |
| GitHub with the check of branch protection; one repository per project; ABAP in abapGit format with abaplint and transpiled unit tests | CAP, UI5/Fiori, generic code |
| Deployment to the development system through ARC-1 with one transport request per work item, activation, ATC and ABAP Unit | abapGit adapter; sandbox; deployment tracking and triggers |
| Reference agent adapter | Second adapter |
| Set-up by configuration: connections to Cloud ALM, GitHub and ARC-1, activation of the template; XSUAA sign-in | Administration and template views; other sign-in mechanisms |
| Links and activity entries in Cloud ALM | Status entry, tags, custom fields, reports as documents |
| UI: work list, run view, diff with findings | Review views, template and administration views, audit view, deployment views |

With D28 the first milestone reaches the development system through ARC-1, the path already shown
to work in the manual flow (`../demo/RUNSHEET.md`). The abapGit adapter follows, because it is the
less proven of the two (R2). A4H is the only ABAP system of the first milestone and serves as sandbox and
as development system; the milestone's template states this through the setting of D34. Runs of the first milestone end with their delivery phase, because
tracking follows later (RUN-08).

## 10. Assumptions, constraints and risks

Assumptions:

| ID | Assumption |
| --- | --- |
| A1 | Customers that want system checks before the development system provide a sandbox. |
| A2 | Customers operate the CI runners their pipelines run on. For ABAP the runners need no network access to an SAP system (D45); for other technologies they need access to the runtimes they deploy to. |
| A3 | The scale figures in NFR-11. |
| A4 | Customers operate ARC-1 where it reaches their SAP systems and give ECF keys for it: for the systems ECF deploys to, a key that may write to the packages of the project, with their sub-packages, and create transport requests (D45); for those and for the systems after development whose transport state ECF shall show, a key that reads (D27, D44). |
| A5 | The identity provider in front of ECF delivers the email address that Cloud ALM uses for the same person (D30, S11). |

Constraints from the feasibility study that the design cannot remove: F4, F6, F7, F8, F9, F15 and,
for the abapGit adapter, F22.

Risks:

| ID | Risk | Effect | Mitigation |
| --- | --- | --- | --- |
| R1 | SAP API Policy excludes direct ADT access by AI agents, and the ARC-1 adapter is the path ECF starts with (D28). Accepted for now by the product owner (D31). | The starting path for ABAP may be unusable for customers who follow the policy strictly. | Agents never call SAP themselves: they write files, and the adapter deploys after the gates. Stated in the documentation (DEP-03). abapGit adapter as the endorsed alternative, kept reachable by GIT-09. |
| R2 | The abapGit adapter, the path SAP names as endorsed, is unproven on every ABAP landscape: a pull triggered from outside needs an ABAP-side wrapper or abapGit's ADT backend, abapGit's own pull without UI is not yet released, and software component pull is ruled out for code authored in git (F11). | Customers who cannot use ARC-1 have no ABAP path until it is proven. | ECF starts with ARC-1 (D28); spikes S2 and S3; evaluate ARC-1's git tool and the community wrappers before writing an own one; gCTS as alternative on-premise. |
| R3 | Reading at intervals shows a change up to one interval late, and misses changes that do not move an object's change time. Tested: status, title, custom field and approval state of a task and the priority of a feature move it; tags, comments and links do not. | A trigger on a tag fires only at the full comparison, and an answer given as a comment is not noticed by change time. | Templates trigger on status, approval state or custom fields; CALM-04 full comparison; ECF reads the comments of work items it waits on; webhooks later (CALM-18). |
| R4 | Features API is beta and has shown defects. | Write-backs fail or change behaviour. | CALM-09 to CALM-11, NFR-16, tested API matrix. |
| R5 | AI-generated ABAP quality is low without system feedback. | Offline-only templates produce code that fails on activation. | COD-02; the standard templates check without a system before the approval (D54) and in the development system after it (D53); a project with a sandbox adds the system's checks before the approval; COD-08 keeps gaps visible, such as unit tests that could not run without a system. |
| R6 | Agent-agnostic design: quality differs by agent. | Unpredictable results, support load. | AI-02 schema validation, AI-03 conformance tests, list of verified adapters. |
| R7 | Reviewers approve without reading. | Controls exist on paper only. | UI-11 relevance ordering, COD-09 evidence, GOV-01 records the exact revision; dashboards later. |
| R8 | No UI5 diff control exists. | Custom control with accessibility work. | Spike S6. |
| R9 | Fixed Cloud ALM statuses do not match a customer's process. | Templates cannot be expressed. | TPL-11 tags and custom fields; ECF holds the detailed stage state. |
| R10 | Git and SAP system drift apart. | Deployments overwrite direct changes. | TEC-06. |
| R11 | Model and agent products change quickly. | Adapters break. | AI-04 configurable endpoint, NFR-13 versioned interfaces. |
| R12 | The Features API exposes the feature status and the ids of the assigned transports, but not the system a transport has reached or its import state (checked in the live metadata, 2026-11-28). | ECF cannot tell quality from pre-production for ABAP. | DEP-11 reads the transport state from the SAP systems through ARC-1; CALM-16 states what ECF can show without it; spike S9; mapping by status in TPL-21. |
| R13 | The fixed feature statuses have no step between "Successfully Tested" and "Ready for Production", so a pre-production deployment of non-SAP code has no status of its own to trigger on. | Pre-production cannot be triggered from the status alone. | The template names a tag or custom field for it (D22, TPL-20); whether such a change is seen in time is part of S1. Alternatively deploy to pre-production and production from the same status with a gate of the git provider in between (DEP-18). |
| R14 | A feature with ABAP and non-SAP parts is deployed by two owners at different times. | Parts of one feature reach production out of step. | RUN-09 divergence warning; DEP-14 triggers from the same status change Cloud ALM uses. |
| R15 | A production deployment is triggered by a status change. | A wrong reading could deploy. | ECF acts only on state it has read from Cloud ALM itself (D32) and reads the feature again immediately before triggering (DEP-16). If webhooks are added later, an event alone never triggers a deployment. |
| R16 | Comments on features are not yet in the Cloud ALM interface (live metadata checked on 2026-11-28), and the release date is not known. | Until then the activity of agents on a feature is visible in ECF only (D26), although features drive build and deployment. | Link from the feature to ECF (VIS-01 to VIS-03); activity entries on requirements and user stories are unaffected; VIS-06 switches by itself. |
| R17 | ECF writes much into Cloud ALM. | Comments and tasks created by agents bury the entries of people; analytics count agent tasks as project work. | VIS-08 one entry per stage, VIS-13 visibility levels, VIS-04 marking so that ECF objects can be filtered out. |
| R18 | Everything ECF writes appears under one technical user, and work items for agent stages need an assignee, while Cloud ALM has no agent users. | Readers cannot see from Cloud ALM's own author field who or what acted. | CALM-12 and VIS-04 name the actor in the text; assign agent work items to the accountable person; name the service instance recognisably; S10. |
| R19 | A project starts with one repository and several root packages (D28) and later wants or needs the abapGit path. | abapGit cannot pull that layout (F22). | GIT-09 keeps each package folder a complete abapGit tree; then either a common super-package, or mirror repositories per root package (DEP-19), or several repositories. |
| R20 | Joule Studio agents can be invoked only as a named user, SAP's statements on general availability conflict, the set-up is a manual system admin task in SAP for Me, and the edition that can be called from outside lacks external MCP servers and document grounding. Pricing after the promotional period (ends 2026-12-31) is not known. | Support depends on SAP's delivery, which is why it is on the roadmap (D23); steps run with a person's authorisations; the agent cannot read ECF or git on its own. | AI-18 to AI-20 as later requirements; spike S12 when the topic is taken up. |
| R21 | GitHub Copilot CLI has no identity that is not a person's outside GitHub Actions, except with the customer's own model key. | On Forgejo and GitLab the second adapter conflicts with AI-14. | AI-17 limits where it is offered; the reference adapter remains available everywhere. |
| R22 | The files the ARC-1 path works with are not a complete abapGit repository. In the existing manual flow they are source files with abapGit-like names, without abapGit's metadata files, and tables are kept as source where abapGit uses a metadata file (section 11.1). ARC-1 writes a defined set of object types (programs, classes, interfaces, function groups, CDS objects, behaviour and service definitions, tables, domains, data elements, message classes). | GIT-09 asks for a complete abapGit tree per package; without it the abapGit adapter cannot pull the repository, and object types outside the set cannot be deployed on the starting path. | Decided: complete abapGit format (D36), so the gap is closed by the adapter translating abapGit's metadata files (DEP-04). S2 has to prove that translation on a real project, including tables and metadata objects; DEP-04 pre-check for object types outside the set. |
| R23 | ARC-1 can read table contents and create customizing transport requests, but its documentation shows no way to write configuration entries; SAP standard configuration is made in the system's own configuration tools. Reading configuration tables can expose business data. | The factory can propose, hand over and verify configuration, not perform it (CFG-06 stays later). | CFG-04 keeps the person in the system; CFG-03 limits reading to a list of tables; watch ARC-1 and SAP for a write interface. |
| R24 | The ABAP system of the first milestone, A4H, runs on a trial licence that SAP no longer renews (stated by the product owner on 2026-12-01). Its licence ends on 23 February 2027. | Everything that is tested against an ABAP system loses its test system: reading through ARC-1, deployment, activation, ATC, ABAP Unit, transport requests. D33 needs another system. | Do the work that needs A4H first, while it runs. Choose the successor before the licence ends: a BTP ABAP Environment (ABAP Cloud only; sign-in for a technical caller to be checked), a customer sandbox, or an S/4HANA system. Keep recorded answers of the system for tests that do not need a live one. |
| R25 | A4H is not connected to Cloud ALM, and connecting it is not supported (stated by the product owner on 2026-12-03). A transport request with a target cannot be released on A4H either (architecture, section 12.4). | What joins ABAP transports and Cloud ALM cannot be tested with the systems at hand: a transport assigned to a feature (DEP-07, CALM-15 to CALM-17), and the state of a transport after its release and in later systems (DEP-11, S9). A request without a target can be released, in a package without a transport layer; that was used to test what a request records for an object that came with a released one. | Build these parts against recorded answers and the documented interfaces, and mark them as not tested end to end. Test them on the first landscape that has Cloud ALM connected to an ABAP development system; this is a criterion for the successor of A4H (R24). |

## 11. Open points

Spikes needed before design:

| ID | Question |
| --- | --- |
| S1 | Reading Cloud ALM at intervals on a real tenant: which changes move the change time of a task and the modification time of a feature (status, sub-status, approval state, tags, custom fields, assignee, comments, links); how deletions show; whether the approval state of a requirement can be set through the interface without Cloud ALM's workflow integration; request volume for a realistic number of projects. Webhook behaviour is examined only when CALM-18 is taken up. |
| S2 | ABAP deployment paths on on-premise S/4HANA. ARC-1: which object types of a real project it can write from abapGit-format files, deletions and renames, and how its files compare with abapGit's own. abapGit pull triggered from a CI runner: mechanism (ARC-1's git tool, community wrappers, abapGit's new pull class, own handler), pull of an exact commit, authorisations, transport handling, error reporting; folder logic "full" with a super-package and with namespaces. Compare with gCTS. |
| S3 | BTP ABAP Environment: ARC-1 writing from files and running ATC and ABAP Unit there; for the abapGit adapter, which interface brings code authored in git into the system and whether an exact commit can be pulled. |
| S5 | Agent step contract proven with two different agent products for both step types, Claude Code and GitHub Copilot CLI, one of them through SAP AI Core; result validation where the product enforces no schema. |
| S6 | Diff view for the first milestone (D37): whether the chosen editor loads inside a Fiori application hosted on BTP (size, security policy for its background workers), CDS highlighting, and the level of accessibility it reaches. **Answered by spike SP-5 on 2026-12-09** (architecture, section 12.7): it loads, 1.1 MB compressed and only when a diff is opened; it needs its worker from a file of the same origin and inline styles in the policy; CDS needs a small grammar of ECF's own. Open: a full assessment of accessibility. |
| S7 | Sandbox strategy for on-premise: separate system, throwaway package, or an emulated system such as open-steamgate (architecture, section 12.5, which also says why a separate client does not separate code); how to restore. For BTP ABAP Environment: time and cost of a throwaway system per run compared with a permanent sandbox. |
| S9 | Transport state on a real landscape: what ARC-1 returns for a transport in the development system and in a system it was imported into, and whether that is enough to tell the environments apart; whether a deployment by Cloud ALM changes the modification time of the feature; whether the role assignments of a feature, which the live metadata lists with user and time, show who moved it. |
| S10 | How ECF's writes appear in the Cloud ALM UI on a real tenant: author shown for comments and objects created through the API; whether links and external references of features are displayed and clickable; whether comments on features can already be read and written through the interface, and whether they can be changed and deleted like task comments; where external integration items of a project appear; whether custom fields must be set up per project before they show; whether comments written through the API notify users; whether members of a Cloud ALM project team can be matched to ECF users. |
| S11 | Sign-in: which token claim equals the Cloud ALM user id and assignee, for users kept in IAS and for users of a corporate identity provider behind IAS; which identifier is stable enough to store with an approval; whether an application outside BTP can be registered in IAS for sign-in and under which licence terms; session handling for the UI without the SAP application router. |

### 11.1 Results of the first spikes

Run on 2026-11-28 against the Cloud ALM tenant in region eu20 and the ABAP system A4H. Test objects
in Cloud ALM are marked "ECF spike" and "safe to delete".

| Spike | Result | Still open |
| --- | --- | --- |
| S1 Reading Cloud ALM | **Task:** status, title, a custom field and the approval state of a requirement move the change time and are found by the read with a change-time filter. Tags, a new or changed comment and a new or renamed link do not move it. **Feature:** a priority change moves the modification time (resolution one second); a new link or external reference does not. **Approval:** a requirement can be set to "Ready for Approval" and then to Approved through the interface without Cloud ALM's workflow integration; after that the interface refuses any other approval state. **Volume:** one reading cycle for one project is two requests and took half a second. | Status change of a feature, sub-status and assignee of a task, a tag change on a feature made in the UI, and deletions were not tested. |
| S10 Visibility | A comment written through the interface carries the author "EXTERNAL_API"; comments can be changed in place. A task returns no field that says who created or changed it. Links on tasks can be renamed; a feature keeps a link and an external reference with id, name and address. Creating an external integration item on the project was refused (403) with the present service instance. The one team of the test project returned no members. **In the Cloud ALM UI:** the comment appears under "Recent Comments" with the author "API", the mark "Edited" and its formatting; the task shows "Created" and "Changed" with the author "System"; tags appear as labels on the task and the task list offers a filter by tag; the link on a task and on a feature appears under "References" with its name and opens the address. The external reference of a feature is not shown in that section. The feature page has a comments button, so comments on features exist in the UI. | Where the UI shows a custom field and whether it needs set-up per project; where an external reference of a feature appears, if anywhere; whether a comment written through the interface notifies users; which scope the external integration item needs; team members through the roles of a team. |
| S2 Deployment through ARC-1, small case | In a local package on A4H, an interface and a class with a local test class were created from files, activated together, read back with unchanged source, changed, renamed (created under the new name, old one deleted) and deleted. ABAP Unit ran on the system and reported the passing and the failing case correctly. **Finding:** the system deleted an interface that an active class still used, without refusing. **Finding:** the files of the existing manual flow are not complete abapGit repositories (R22). | Tables, CDS objects and metadata objects from files, a transportable package with a transport request, a real project, and the comparison with files written by abapGit. |
| abapGit translator (design spike SP-2) | Files in abapGit format (a domain, two data elements, a table, a structure) were translated into ARC-1 writes and deployed on A4H. Nothing in the files lacked a counterpart, and the dictionary matched the files field by field afterwards. A transportable package with a transport request works when the request carries the matching target. **Findings:** the system rejects labels longer than their declared length, which the files do not show offline; a deletion in a transportable package leaves a directory entry until its transport is released. Details in `architecture.md`, section 10.3. | Table features the sample lacked; comparison with files written by abapGit itself. One empty test package, ZECF_SP2, is left on A4H. |

Consequences drawn in this draft: CALM-04, R3, R22, DEP-04 and F5 are updated. For GOV-11, the Tasks
interface gives no way to read who changed a status, so the Cloud ALM channel cannot attribute a
decision on a task today.

Not in this list: S4 was dropped with D31. S8 (Cloud ALM workflow hooks) waits for webhooks
(CALM-18), and S12 (Joule Studio agents called through the Agent Gateway) for the roadmap item (D23).

Questions to the product owner: none open. The answers given are the decisions of section 3.

## 12. Sources

Local:

- Cloud ALM OpenAPI specifications in `../calmcp/YAML/` (Tasks 1.0.31, Features 1.0.6, Documents 1.0.4, Projects, Resource Changes).
- `../calmcp/README.md` and `../calmcp/docs/UPDATES.md`: verified API behaviour, update limits, rich text and image handling.
- `../calm-api-findings/calm-api-findings-2026-11-04.md`: tenant-tested defects of the Cloud ALM APIs.
- `research-software-factory.md` (this folder): earlier research on a GitHub-centred factory with Claude; source of the requirements on the design as pull request, the independent reviewer, agent roles in the repository, who may start generation, rework by comment, collisions, the system context document and organisation credentials, and of the licensing and network facts behind D9.
- `../demo/RUNSHEET.md`: the manual flow (requirement, local ABAP files, abaplint, transpiled tests, ARC-1, ATC, document) that ECF turns into a governed process.

SAP Cloud ALM:

- API Guide for SAP Cloud ALM, pages on webhooks, subscriptions, external workflows, rate limits and authentication: https://help.sap.com/docs/CloudALM/fe419bfabbdc46dfbddbfd78b21483d5/
- External API Management: https://help.sap.com/docs/cloud-alm/applicationhelp/external-api-management
- Joule agents in Cloud ALM (operations only): https://support.sap.com/en/alm/sap-cloud-alm/operations/expert-portal/joule-agentic.html

SAP development and policy:

- SAP API Policy: https://help.sap.com/doc/sap-api-policy/latest/en-US/API_Policy_latest.pdf
- SAP API Policy FAQ v1.3: https://d.dam.sap.com/x/UL9AiqH/SAP_API_Policy_FAQ_v1.3_June.pdf
- ARC-1 on the API Policy: https://docs.arc-1-mcp.com/sap-api-policy-and-architecture/
- abapGit documentation, background mode and API: https://docs.abapgit.org/
- gCTS with bring-your-own-git on BTP ABAP Environment: https://developers.sap.com/tutorials/abap-environment-gcts-byog.html
- abaplint rules: https://rules.abaplint.org/ ; ABAP cleaner: https://github.com/SAP/abap-cleaner
- Project Piper status: https://github.com/SAP/jenkins-library , https://github.com/SAP/project-piper-action
- Project Piper, read at commit `9d368f4` (2026-11-11) for section 4.1: `resources/metadata/`, `resources/com.sap.piper/pipeline/`, `pkg/orchestrator`, `pkg/piperenv`, `pkg/toolrecord`, `pkg/abaputils`, `pkg/gcts`, `documentation/docs/configuration.md`, `LICENSE` (Apache-2.0)
- ABAP code generation benchmark: https://arxiv.org/abs/2601.15188
- SAP on agentic ABAP: https://news.sap.com/2026/08/with-agentic-ai-abap-takes-evolution-to-the-next-level/
- CAP lint: https://cap.cloud.sap/docs/tools/cds-lint/ ; UI5 linter: https://github.com/SAP/ui5-linter
- FlashPipe for Integration Suite: https://engswee.github.io/flashpipe/flashpipe-cli.html

Git providers and agents:

- GitHub workflow dispatch returning run ids: https://github.blog/changelog/2026-02-19-workflow-dispatch-api-now-returns-run-ids
- GitHub check runs: https://docs.github.com/en/rest/checks/runs
- Forgejo Actions reference: https://forgejo.org/docs/latest/user/actions/reference/
- GitLab pipeline triggers: https://docs.gitlab.com/ci/triggers
- Claude Code headless mode and gateways: https://code.claude.com/docs/en/headless.md , https://code.claude.com/docs/en/llm-gateway.md
- LiteLLM provider for SAP generative AI hub: https://docs.litellm.ai/docs/providers/sap

Sign-in, abapGit and further agent products:

- CAP authentication: https://cap.cloud.sap/docs/node.js/authentication , https://cap.cloud.sap/docs/guides/security/authentication
- Cloud ALM Projects API 1.0.12 and Tasks API 1.0.31 (local specifications): user id of team members and assignees
- MCP authorisation: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
- abapGit changelog and issues: https://raw.githubusercontent.com/abapGit/abapGit/main/changelog.txt , https://github.com/abapGit/abapGit/issues/1237 , https://github.com/abapGit/abapGit/issues/7052 , https://github.com/abapGit/abapGit/pull/7883 , https://github.com/abapGit/abapGit/pull/8023
- abapGit programming interface and background mode: https://docs.abapgit.org/development-guide/api/api.html , https://docs.abapgit.org/user-guide/repo-settings/background-mode.html
- SAP documentation on software components and own git (repository `SAP-docs/btp-cloud-platform`): `docs/50-administration-and-ops/bring-your-own-git-994c961.md`, `docs/50-administration-and-ops/software-component-lifecycle-management-59656c2.md`
- Joule Studio agents: https://help.sap.com/docs/joule-studio/joule-studio/agents
- SAP Agent Gateway, invoking agents: https://help.sap.com/docs/CROSS_DOMAIN_AGENTS/4d8be6737cf24797bf753cbcc6e2288f/418a00aac347473e866cb7987119b9f9.html , https://architecture.learning.sap.com/news/2026/10/27/a2a-agent-gateway-interoperability
- GitHub Copilot CLI: https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference , https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli
- A2A 1.0: https://a2a-protocol.org/latest/blog/2026/03/12/a2a-protocol-ships-v10-production-ready-standard-for-agent-to-agent-communication/

Platform and governance:

- CAP event queues: https://cap.cloud.sap/docs/node.js/event-queues.md
- UI5 code editor control: https://ui5.github.io/docs/08_More_About_Controls/code-editor-cc467b9.html
- EU AI Act omnibus summary: https://www.orrick.com/en/Insights/2026/07/EU-AI-Act-Update-Digital-Omnibus-Finalizes-8-Compliance-Changes
- Prior art overview of spec-driven tools: https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html
- sovanta AI Factory, read on 2026-12-24: https://www.sap.com/products/artificial-intelligence/partners/sovanta-ag-ai-factory.html , https://sovanta.com/ai-factory , https://sovanta.com/agent-call/
- sovanta SHAPE, read on 2026-12-24: https://sovanta.com/en/shape/ , https://shape.solutions/en/ , and the transcript of a product video supplied by the product owner

## Appendix: renumbered requirement ids

Ids of drafts 0.1 to 0.11 that changed in this consolidation, as old → new. Ids not listed kept
their number. Decisions, findings, risks and spikes keep their numbers; assumptions were renumbered
(old A3, A4, A6 are now A1, A2, A3).

| Area | Changed ids |
| --- | --- |
| CALM | 06 → 05, 08 → 06, 09 → 07, 10 → 08, 11 → 09, 12 → 10, 13 → 11, 14 → 12, 15 → 13, 16 → 14, 17 → 15, 18 → 16, 19 → 17, 05 → 18, 07 → 19 |
| TPL | 21 → 16, 22 → 17, 23 → 18, 18 → 19, 19 → 20, 20 → 21, 16 → 22, 17 → 23 |
| SOL | 07 → 03, 03 → 04, 04 → 05, 05 → 06, 06 → 07 |
| GIT | 06 → 05, 07 → 06, 08 → 07, 09 → 08, 15 → 09, 12 → 11, 11 → 12, 05 → 14, 14 → 15 |
| TEC | 04 → 03, 05 → 04, 06 → 05, 09 → 06, 10 → 07, 11 → 08, 03 → 09, 07 → 10, 08 → 11 |
| DEP | 19 → 04, 04 → 05, 15 → 06, 06 → 07, 17 → 08, 05 → 09, 16 → 10, 18 → 11, 07 → 12, 08 → 14, 09 → 15, 10 → 16, 11 → 17, 12 → 18, 20 → 19, 14 → 20 |
| UI | 17 → 02, 18 → 03, 19 → 04, 20 → 05, 21 → 06, 02 → 07, 03 → 08, 04 → 09, 05 → 10, 06 → 11, 07 → 12, 08 → 13, 09 → 14, 10 → 15, 11 → 16, 12 → 17, 15 → 18, 16 → 19, 13 → 20, 14 → 21, 22 → VIS-20 |
| AI | 16 → 15, 17 → 16, 21 → 17, 15 → 21 |
| VIS | 20 → 06, 06 → 07, 07 → 08, 08 → 09, 09 → 10, 10 → 11, 11 → 12, 12 → 13, 13 → 14, 14 → 15, 15 → 16, 16 → 17, 17 → 18, 18 → 19, 19 → 21 |
| NFR | 18 → 02, 02 → 03, 03 → 04, 04 → 05, 05 → 06, 06 → 07, 07 → 08, 08 → 09, 09 → 10, 10 → 11, 11 → 12, 12 → 13, 13 → 14, 17 → 15, 14 → 16, 15 → 17, 16 → 18 |

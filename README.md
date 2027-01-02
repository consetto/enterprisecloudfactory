<p align="center">
  <img src="docs/assets/ecf-logo.svg" alt="Enterprise Cloud Factory" width="420">
</p>

# Enterprise Cloud Factory (ECF)

**AI agents that build SAP software inside your process, not around it.**

Enterprise Cloud Factory (ECF) is an open-source software factory for SAP development. It picks up
a requirement from SAP Cloud ALM and takes it to working code: an AI agent reviews the
requirement, drafts the design and writes the ABAP, automated checks test it, and people approve
each step in the tools they already use, Cloud ALM and GitHub.

Not all code comes from an agent. ECF checks and reviews the code your developers write in the
same way, also when they wrote it directly in the SAP system.

[Website](https://enterprisecloudfactory.com) · [How it works](#how-it-works) ·
[Try it](#try-it) · [Documentation](#documentation) · [Contributing](#contributing)

> **Early stage.** ECF is not stable yet and has not run in production. The whole chain has run
> end to end on a test landscape: a Cloud ALM test tenant, GitHub and an ABAP trial system.
> Feedback is very welcome.

<p align="center">
  <img src="docs/assets/requirement.webp" alt="A requirement in ECF: the review by an AI agent with its open questions, and the stages of the process from requirement review to deployment, waiting for the approval of a person" width="900">
</p>

## Why

A coding agent can write an ABAP class in a minute. In a company, that is not the hard part. The
hard part is everything around it:

- Who asked for this change, and who approved it?
- Was it checked and tested before it reached the system?
- Where is the code, and which version is in which system?
- Can an auditor see afterwards what happened, and what the AI did?
- Does the deployed code do what was requested?
- Does the final code comply with project-specific development guidelines (e.g., Clean Core)?

Today most teams answer these questions by hand, or not at all, once an agent writes the code.
ECF answers them by design. Every change starts from a work item in Cloud ALM, lives in git,
passes the same checks, waits for the same approvals, and leaves a record.

## How it works

You describe your process once, as a template: which steps run, in which order, what an AI agent
does, what is checked, and where a person has to approve. ECF then runs every work item through
that process.

The code can come from an agent or from your developers. Both ways end in the same checks and
the same approvals.

```mermaid
flowchart LR
  R["Requirement<br/>in Cloud ALM"] --> A1["AI reviews<br/>the requirement"]
  A1 --> P1{{"Person<br/>approves"}}
  P1 --> A2["AI drafts the design<br/>and writes the code"]
  P1 --> H["Developer writes the code,<br/>in git or in the SAP system"]
  A2 --> C["Checks and<br/>AI code review"]
  H --> C
  C --> P2{{"Person<br/>approves"}}
  P2 --> S["Code in git and<br/>in the SAP system"]
```

### When an agent writes the code

One requirement, from start to finish, with the delivered template `abap-feature`:

1. A requirement in Cloud ALM is set to "Ready for Approval".
2. An AI agent reviews it. It can look things up in your SAP system, read-only. It writes its
   review and its open questions to the requirement as a comment.
3. A person approves the requirement in Cloud ALM.
4. An agent drafts the technical design. It arrives as a pull request. Merging it approves it;
   a review that requests changes sends it back to the agent.
5. An agent writes the code and the unit tests, in a second pull request.
6. ECF checks the code: abaplint, unit tests, and an AI code review with findings at their
   lines. A project with a sandbox system adds syntax check, unit tests and ATC there.
7. A reviewer approves and merges the pull request in GitHub; a review that requests changes
   sends the code back to the agent.
8. ECF brings the approved commit into the development system, on a transport request, runs
   syntax check, unit tests and ATC there, and links everything to the feature in Cloud ALM.

What does not pass goes back to the agent with the findings, and the round starts again.

### When your developers write the code

Most ABAP is still written by people, and much of it directly in the development system. ECF
does not ask them to work differently. It looks at their code at two points.

**In the pull request.** A developer who works with git opens a pull request for the
requirement. With the template `code-review`, an AI agent reviews it against the requirement,
with findings at their lines, and a person approves and merges it. The template `abap-change`
does the same with the automated checks before the review, and then brings the approved commit
into the development system.

**When the feature is tested.** A developer who works in the SAP system never opens a pull
request. Their code is in transport requests. With the template `feature-check`, ECF steps in
when the feature is set to "Successfully Tested" in Cloud ALM, before it moves on:

1. ECF reads which transport requests belong to the feature, and what they hold.
2. It runs the syntax check, the unit tests and the ATC on those objects in the development
   system, as they are there.
3. An AI agent reviews the code against the requirement and its design: does it do what was
   asked for?
4. ECF compares the code with git. Where the system holds a newer version, it opens a pull
   request, so that git knows what moves on. Or the check fails; your template decides.

The result is shown with the feature. Which status starts the check is a setting of the
template.

<table>
  <tr>
    <td><img src="docs/assets/run.webp" alt="A run in ECF with its steps and checks, waiting for an approval"></td>
    <td><img src="docs/assets/code-review.webp" alt="The change of a pull request with a finding of the AI code review at its line"></td>
  </tr>
  <tr>
    <td align="center"><sub>A run with its steps, waiting for a person</sub></td>
    <td align="center"><sub>The AI code review, with a finding at its line</sub></td>
  </tr>
</table>

### Templates that come with ECF

You do not have to start with the whole chain. Each template is a process you can switch on by
itself. A project has one template in use for requirements, and one for features.

| Template             | What it does                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approval-only`      | Follows a requirement from "Ready for Approval" to its approval. No AI. The smallest start                                                            |
| `requirement-review` | An AI agent reviews each requirement and writes the review to Cloud ALM                                                                               |
| `code-review`        | An AI agent reviews the pull request of a requirement, with findings at their lines                                                                   |
| `abap-change`        | Checks and AI review of the pull request; after approval and merge, deployment to the development system, with syntax check, unit tests and ATC       |
| `abap-generate`      | An AI agent writes the change and opens the pull request; review, approval and deployment follow                                                      |
| `abap-feature`       | The whole chain from requirement to code, as described above                                                                                          |
| `feature-check`      | When a feature is set to "Successfully Tested": checks what its transport requests hold, reviews it against the requirement, and compares it with git |

A template is a YAML file. You copy one, change the steps, the checks and the approvals, and keep
it in the repository of your project.

## What keeps it safe

- **People approve.** An agent cannot approve anything. Code reaches the development system only
  after a person approved it.
- **The agent has no keys.** It has no SAP user and cannot push to git. What it looks up in the
  SAP system, it reads through ECF, read-only. It returns a result, and ECF decides what happens
  with it.
- **All code is in git.** Every change is a commit in a pull request, also the design.
- **Every step is recorded.** The audit record shows who or what did which step, and every call
  of a model with its cost. It cannot be changed afterwards without notice.
- **Costs have a limit.** Every agent step has a limit in dollars, and so can a whole run.
- **You choose the process.** Nothing runs that your template does not say.

The [architecture](docs/architecture.md) lists the threats ECF is built against, and for each one
the tests that prove the control (section 8).

## Try it

ECF is a Node.js application with a PostgreSQL database. You need Node.js 24 or 26 and Docker.

    git clone https://github.com/consetto/enterprisecloudfactory.git
    cd enterprisecloudfactory
    npm install
    npm run db:up && npm run db:deploy
    npm run ui:build && npm start

Then open http://localhost:4004/ui/ and sign in as `developer` with an empty password. On a
developer machine the users are mocked.

The pages stay empty until ECF is connected to a Cloud ALM tenant. To do real work it needs:

| For                | You need                                                                         |
| ------------------ | -------------------------------------------------------------------------------- |
| Work items         | An SAP Cloud ALM tenant with an API service instance                             |
| AI steps           | A key for the Claude API                                                         |
| Code and approvals | A GitHub repository, with ECF installed as a GitHub App                          |
| The SAP system     | An [ARC-1](https://github.com/arc-mcp/arc-1) server in front of your ABAP system |

[Connecting ECF to your systems](docs/setup.md) goes through them one at a time, starting with
the smallest template. Use test systems.

To run ECF for a team, see [Installing on SAP BTP](docs/installation-btp.md). ECF was installed
that way once, for a test landscape; the guide says what was tried there and what was not.

## Status and roadmap

Works today, on a test landscape:

- Reading work items from Cloud ALM, and writing reviews, links and status back
- Process templates and the engine that runs them, with pause, retry and cost limits
- AI review of requirements, AI design draft, AI code generation, AI code review
- Working with GitHub as an App: branches, pull requests, checks, approvals
- Deployment of ABAP to a sandbox and a development system through ARC-1, with syntax check,
  unit tests and ATC
- Checks that need no SAP system: abaplint and unit tests in the CI pipeline
- The check of a tested feature: system checks, AI review against the requirement, comparison
  with git
- A web UI for requirements, features, pull requests and runs, and for the administration
- Access per project, from the team of the project in Cloud ALM
- The audit record
- Installation on SAP BTP, with sign-in through the platform

Next:

- Extensive Testing on SAP BTP (aka SAP Business AI Platform)
- The check of a tested feature with transport requests that Cloud ALM assigns
- Integration with SAP Joule Studio, as soon as SAP makes it possible to call its agents from
  outside, so that agents a customer builds there can take over steps of a process
- Technologies beyond ABAP. The core is built for it; ABAP is the first
- Agent dependency

## Built on

ECF stands on the work of others:

- [ARC-1](https://github.com/arc-mcp/arc-1) connects ECF and its agents to the ABAP system
- [abaplint](https://abaplint.org) checks ABAP without a system
- [abapGit](https://abapgit.org) defines the file format the code is kept in
- [SAP Cloud Application Programming Model](https://cap.cloud.sap) is the base of the app:
  services, database access, sign-in and event queue
- [calmcp - CALM MCP](https://github.com/consetto/calmcp) shares its Cloud ALM client with ECF

## History

ECF started in November 2026, because there was no software factory for SAP development.

SAP Cloud ALM is the standard tool for managing SAP projects: requirements, features, tests and
transports. But it treats development itself as manual work. A developer reads the requirement,
writes the code, and moves the status by hand.

That is changing right now. Agents write a growing part of the code, and a development lifecycle
that is led by agents needs its own rules: what an agent may do, what has to be checked, and
where a person decides. The place for these rules is the tool that already manages the project.
So we built a software factory that works with Cloud ALM instead of replacing it.

The first weeks went into requirements, architecture and three design spikes. The build of the
first milestone followed, one step of the chain at a time, each tried against real systems. In
December 2026 the first requirement went through the whole chain, from Cloud ALM to a class in
an ABAP system.

## Documentation

- [Connecting ECF to your systems](docs/setup.md)
- [Process templates](templates/README.md)
- [Installing on SAP BTP](docs/installation-btp.md)
- [Which data goes where](docs/data-protection.md), licence conditions of the agents, SAP's API Policy
- [Working on ECF](docs/development.md)
- [Requirements](docs/requirements.md) and [architecture](docs/architecture.md), with every
  decision and its reason
- [Earlier research notes](docs/research-software-factory.md)

## Contributing

Feedback is the most useful contribution at this stage. If something is unclear, does not fit
your landscape, or does not work, please open an
[issue](https://github.com/consetto/enterprisecloudfactory/issues).

For code, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0, see [LICENSE](LICENSE).

Enterprise Cloud Factory is not an SAP product. SAP, SAP Cloud ALM and ABAP are trademarks of
SAP SE.

# Connecting ECF to your systems

How to connect a running ECF to SAP Cloud ALM, a model, an SAP system and GitHub, and how to put
each delivered process template to use. The commands talk to a backend on a developer machine
(see [development](development.md)); for an installation on SAP BTP see the
[installation guide](installation-btp.md).

The templates build on each other. Start with Cloud ALM and the smallest template, and add one
connection at a time.

## Cloud ALM

To let the local backend read a Cloud ALM tenant, start it with the credentials of an API service
instance in the environment, and connect a project as the mocked system admin:

    node --env-file=/path/to/env-file node_modules/@sap/cds/bin/serve.js
    curl -u system-admin: -H 'content-type: application/json' \
      -d '{"projectId":"<id of the Cloud ALM project>"}' \
      http://localhost:4004/odata/v4/admin/connectProject

The work items of the project are then read once a minute. `/odata/v4/admin/ReadingStatus` shows
how far the reading has come. Without credentials the backend starts and reads nothing.

In the UI a system admin does the same on the page "Administration", with "Connect project":
the projects Cloud ALM shows to ECF are offered in a list (`cloudAlmProjects()` of the same
service), and the id can be typed where the list cannot be read. The column "Reading of Cloud
ALM" shows a warning when work items were left out because ECF could not read them, with their
keys. A project that is connected again more than 24 hours after its last reading starts from a
new baseline: what changed in Cloud ALM in between starts no run, and the answer says so.

## Process templates

A process template says what ECF does with a work item. `templates/` holds one folder per
template; the format is described in `packages/template-schema/template.schema.json`, and
[section 7.7 of the architecture](architecture.md) explains it. To follow the requirements of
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

More about templates: [templates/README.md](../templates/README.md).

## AI review of a requirement

The template `requirement-review` has an AI agent review each such requirement first and writes
the review to the requirement as a comment, with a link to the run and the tag `ECF`. It needs a
key for the Claude API in the environment, and ECF must be allowed to write to Cloud ALM:

    CDS_CONFIG='{"ecf":{"cloudAlm":{"write":true},"publicUrl":"http://localhost:4004"}}' \
      node --env-file=/path/to/calm-env-file --env-file=/path/to/model-env-file \
      node_modules/@sap/cds/bin/serve.js

The second file sets `ANTHROPIC_API_KEY`, a key of the organisation, and `ANTHROPIC_WORKSPACE_ID`
when the key is not tied to one workspace. Model, prices and the address of the interface are
settings under `ecf.agents.claude` ([Settings](#settings)). What the agent is told is in the files
of the template: adapt `knowledge/system-context.md` to your landscape before you rely on a
review. `/odata/v4/run/AgentCalls` shows every call with its tokens and ECF's estimate of the
cost; a system admin stops all agent steps with `/odata/v4/admin/stopAgents`.

When every model declines a review, of a requirement, of code or of a tested feature, the step
fails and can be retried. A person with the role that approves at the next gate can also review
in place of the agent and continue the run, with "Continue without the AI review" on the page of
the run, or with a call:

    curl -u requirement-engineer: -H 'content-type: application/json' \
      -d '{"note":"<what you reviewed and found, 10 to 2000 characters>"}' \
      "http://localhost:4004/odata/v4/run/Runs(<run id>)/continueWithoutReview"

Before the run goes on, ECF writes where the review would be, the entry on the requirement in
Cloud ALM or the check and the comment in the pull request, that it was not reviewed by AI and
who reviewed it, with the note; with `ecf.publicUrl` set, also a link to the run. Where that
cannot be written the action answers 502 and the run stays where it was; the action can be
repeated. A template forbids this for a step with `declined: fail`.

## Letting an agent read the SAP system

The reviewer can also look things up in the SAP system the project is about, read-only, through
an [ARC-1](https://github.com/arc-mcp/arc-1) server. Give the backend the address of ARC-1 and a
key whose profile there only reads, as `ECF_ARC1_URL_<NAME>` and `ECF_ARC1_KEY_<NAME>`, name the
system for the project (`/odata/v4/admin/Projects('<id>')/nameSapSystem`), and keep the line
`sapSystem: read` on the step in the template. `/odata/v4/run/AgentCalls?$expand=toolCalls` shows
every lookup that was made.

## GitHub

ECF works with repositories at GitHub as a GitHub App. `ECF_GITHUB_APP_ID` is the client id or
the App id, `ECF_GITHUB_APP_KEY_FILE` the path of the private key (or `ECF_GITHUB_APP_KEY` the
key itself). The App needs these repository permissions: contents, pull requests, checks, commit
statuses and actions read and write; administration and metadata read; none for workflows. A
system admin connects the repository of a project (`/odata/v4/admin`, action `connectRepository`
of a project) and maps the GitHub accounts of reviewers to persons of ECF (`mapGitAccount`). On
the page "Administration" the repository and its branch are chosen from lists of what the App
can reach (`repositories()` and `branches(repository)`), and typed where a list cannot be read
or does not hold them all; emptying the repository disconnects it, after a question. When an
account is mapped, ECF asks GitHub for the account of that number: a number GitHub does not
have and the account of a program are refused, and the login ECF keeps and shows is the one
GitHub gave. This needs the App installed at least once, and no further permission. ECF
reads the pull requests its runs wait for every minute. With `ECF_GITHUB_WEBHOOK_SECRET` set and
the address `/webhooks/github` reachable for GitHub, a delivery makes ECF read at once. A project
keeps its process templates under `.ecf/templates/` in its repository.

## AI review of a pull request

The template `code-review` has an AI agent review the pull request with the change for a
requirement. It needs the GitHub App, the repository of the project, and the key for the Claude
API. Add the tag `ecf-code-review` to the requirement, or start the run by hand:

    curl -u developer: -H 'content-type: application/json' \
      -d '{"kind":"task","workItem":"<id of the requirement in Cloud ALM>"}' \
      http://localhost:4004/odata/v4/run/start

ECF attaches the open pull request that names the requirement by its display id in its branch or
its title, as in `feature/3-103-overview`. Any other one a developer attaches, in the page of the
run or with a call:

    curl -u developer: -H 'content-type: application/json' -d '{"number":<pull request>}' \
      "http://localhost:4004/odata/v4/run/Runs(<run id>)/attachPullRequest"

The review appears in the pull request as a check named "ECF code review" with the findings at
their lines, and as one comment that ECF keeps up to date. Errors block: the run then waits for a
commit that resolves them and reviews again. With `sapSystem: read` on the step, ECF also compares
the changed objects with the SAP system and reports what was changed there directly. A project
whose pull requests go to another branch than the default one names it when the repository is
connected (`connectRepository` with `branch`). `/odata/v4/run/Artifacts` holds every review, and
`/odata/v4/run/PullRequests` the commit the last one judged.

## Deployment to the SAP system

The template `abap-change` adds the checks without a system and the SAP system to that. Before
the AI review, abaplint runs in ECF and the unit tests run in a job of the repository's pipeline,
as far as they run without a system; the result is the check "ECF offline check". After people
approved and merged the pull request, ECF brings the approved commit into the development system
of the project through ARC-1, on a transport request, and runs the syntax check, the unit tests
and the ATC there. Code reaches the development system only after its approval; a project with a
sandbox can add the same checks there before the approval (the place is marked in the template).
Where another change to the same object was deployed since the branch started, ECF says so before
the merge; after it, ECF deploys the version of the target branch where that brings the approved
change and nothing else (requirements D78).
The result is a further check on the commit, "ECF system check". It needs:

- for the unit tests without a system, the workflows `ecf-check.yml` and `ecf-check-dispatch.yml`
  and the folder `check-tools` in the repository, on its default branch
  (`runner/github/README.md`, step 6); they need no secret;
- a key for deployment at ARC-1 and the role of each system (next paragraph);
- the development system of the project, named by a system admin: `nameSapSystem` with `role`
  `development`, and `sandbox` for a sandbox where the project has one;
- the manifest `.ecf/manifest.yaml` on the governing branch of the repository, which names the
  package of the repository (architecture, section 7.11);
- the file `.abapgit.xml` on the same branch: ECF reads from there, and never from the change,
  in which folder the objects are and how a folder stands for a package. Without it the step
  fails.

A step that deploys to the development system lists the statuses of the work item that allow it,
and says where the transport request comes from: ECF creates one for the work item
(`transport: ecf`), or a developer names the one Cloud ALM created for the feature
(`/odata/v4/run/Runs(<run id>)/nameTransport`). ECF asks the system for a request that is
named, before it keeps the name: the request must be there and open, and the installation must
have the key for deployments to that system. A deployment to the development system is refused
when the system holds an object in a version the change did not start from; the reason names
the objects and what to do. A request that belongs to a feature whose check has ended can be
named: the answer carries a warning, and a deployment into it marks that check as outdated,
which the page of the feature, the list of features, the bell and a link on the feature in
Cloud ALM then say. "Check again" on the page of the feature starts the check anew. Nothing is
to be configured for it. `/odata/v4/run/Deployments` holds every
deployment with its report, `/odata/v4/run/DeployedObjects` what each run left in which system.

## Code written by an agent

The template `abap-generate` puts an AI agent in front of that: the agent writes the change for
the requirement, ECF commits it on a branch `ecf/<display id>-<title>` and opens the pull
request; the review, the approval and the deployment of the approved commit follow. What the
review or the development system does not accept goes back to the agent with the findings. The
agent works in a job of the repository's pipeline, not in the backend. It needs, beside what
`abap-change` needs:

- the two workflows of the agent (`ecf-agent.yml`, `ecf-agent-dispatch.yml`), the step programs
  and the folder `agent-tools` of `runner/github` in the repository, on its default branch, and
  the model key as a secret of the environment `ecf-agent` of the repository, not as a secret of
  the repository itself (`runner/github/README.md`);
- a developer who starts the first stage and answers for the change:

      curl -u developer: -H 'content-type: application/json' -d '{}' \
        "http://localhost:4004/odata/v4/run/Runs(<run id>)/startStage"

ECF reads the job every 20 seconds (`ecf.git.readJobsEvery`). `ecf.runner` names the model the
agent is started with (`model`, `claude-sonnet-5-5` when not set), the files of the workflows
(`pipeline` and `agentPipeline` for the agent, `checkPipeline` and `checkJobPipeline` for the unit
tests), optionally the commits of the two jobs this installation expects (`commit`,
`checkCommit`), and `repository` for an organisation that keeps the jobs in one repository
([Settings](#settings)). `/odata/v4/run/RunnerJobs` holds every job with the address of its run at
GitHub, `/odata/v4/run/Artifacts` the record of every generated change, and for a run of the
agent that returned none, what it left behind (architecture, section 7.12).

## The whole chain from requirement to code

The template `abap-feature` is the whole chain: the review of the requirement with its approval
in Cloud ALM, the design, the code, its checks and its review, the approval, and the deployment
to the development system; a check in a sandbox before the approval is an option marked in the
template. An agent in the backend drafts the design, reading the repository and the SAP system;
ECF commits it as `docs/design/<display id>.md` and opens a pull request for it. Merging that
pull request approves the design, and the code is then written to it, in a pull request of its
own: a run has one pull request at a time. A review that requests changes sends the design back
to the agent, which reworks it from what the reviewers wrote in their reviews, three drafts at
most (`onChangeRequest` on the gate); closing the pull request without a merge stops the run.
The approval of the code has the same setting: a review that requests changes there sends the
code back to the agent that wrote it, with what the reviewers wrote.
Between design and code ECF settles the feature in Cloud ALM the run works for: the one a person
linked to the requirement, or a new one it creates and links; with several linked features a
developer names one (`nameFeature`). The feature gets the pull requests as links and is set to
"in implementation" once code of the run is on a transport request
(`/odata/v4/run/RunFeatures`). A developer starts the design stage and the implementation stage
(`startStage`). `/odata/v4/run/PastPullRequests` holds the pull requests a run has behind it
(architecture, section 7.13).

## Keys for deployment, and a deployment from folders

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

## Settings

The settings of an installation stand under `ecf` in the configuration of the backend. On a
developer machine that is the variable `CDS_CONFIG`, as in the examples above, or a file
`.cdsrc.json`; on SAP BTP it is the property `CDS_CONFIG` of the backend in the extension file of
the deployment (`deploy/installation.mtaext.example`). Every setting has a default. An interval
is a number with a unit, as in `30s`, `1min` or `24h`; where the table says so, `false` switches
the task off.

| Setting | Default | Meaning |
| --- | --- | --- |
| `ecf.publicUrl` | none | The address under which people reach the installation. ECF builds the links it writes to work items and pull requests from it; without it no link is written |
| `ecf.cloudAlm.write` | `false` | Whether ECF writes to Cloud ALM: comments, links, tags and features for the work items of its runs. On SAP BTP the deployment sets it to `true` |
| `ecf.cloudAlm.readEvery` | `1min` | How often the work items of the connected projects are read. `false` switches the reading off |
| `ecf.cloudAlm.compareEvery` | `1h` | How often the connected projects are read completely and compared with what is stored: for deleted, withdrawn and moved work items, and for changes that move no change time, such as tags. `false` switches it off |
| `ecf.cloudAlm.readTeamsEvery` | `1h` | How often the teams of the connected projects are read, for who reaches a project. `false` switches it off |
| `ecf.cloudAlm.markEvery` | `1min` | How often the links to new runs are added to their work items, and the features whose check has ended are marked in Cloud ALM, for an installation that writes there and knows its address; the same task adds the link that says a check went outdated. `false` switches it off |
| `ecf.cloudAlm.overlapSeconds` | `120` | How far a reading reaches back behind the newest change it has seen. 30 at least: a smaller value is read as 30, with a warning in the log |
| `ecf.cloudAlm.share` | `{"requests": 100, "windowMs": 5000}` | The share of the tenant's request limit ECF takes: so many requests in a window of so many milliseconds |
| `ecf.cloudAlm.links.task`, `ecf.cloudAlm.links.feature` | built from tenant and region | The address of a requirement and of a feature in Cloud ALM, with `{id}` for its id |
| `ecf.git.readEvery` | `1min` | How often the pull requests are read that runs wait for. `false` switches it off |
| `ecf.git.readJobsEvery` | `20s` | How often the jobs in the pipeline are read that runs wait for. `false` switches it off |
| `ecf.runs.costLimit` | none | What a run may cost, in US dollars, when its template names no limit |
| `ecf.runs.parallelSteps` | `6` | How many steps one instance of the backend carries out at the same time |
| `ecf.runs.askAgainSeconds` | `10` | After how long a step is asked for again that found its instance busy |
| `ecf.runs.sweepEvery` | `30s` | How often ECF looks for steps nobody took, steps whose instance is gone, and time limits that have passed. `false` switches it off |
| `ecf.runs.untakenAfterSeconds` | `60` | How long a step may lie in the queue untaken before it is handed over again |
| `ecf.runs.lostAfterSeconds` | `60` | How long a running step may give no sign of life before it counts as lost |
| `ecf.runs.heartbeatSeconds` | `15` | How often the instance that carries out a step says that it is alive |
| `ecf.keys.checkEvery` | `5min` | How often Cloud ALM, the git provider, the model and ARC-1 are asked whether they take the key of ECF. `false` switches it off; a run that is held for a key is then resumed by a person |
| `ecf.keys.expires` | none | When keys end, as `{"pipeline": "2027-06-30"}`: by `cloudAlm`, `git`, `model`, the name of an SAP system, that name with `-deploy`, or `pipeline` for the key agents use in the pipeline. ECF cannot read the end of a key from the key itself |
| `ecf.keys.warnDays` | `30` | How many days before that date system admins are warned |
| `ecf.tasks.watchEvery` | `30s` | How often an instance looks whether a scheduled task is overdue. `false` switches the watch off |
| `ecf.tasks.overdueAfterSeconds` | `120` | How long after its time a scheduled task may not have been carried out before it is asked for again |
| `ecf.tasks.restartWhenStuck` | `true` | Whether an instance ends, so that the platform starts a new one, when its queue has carried out no task for ten minutes although it was asked again. `false` only writes an error to the log |
| `ecf.audit.verifyEvery` | `24h` | How often the audit record is verified. `false` switches the scheduled verification off |
| `ecf.checks.lintThreads` | `2` | How many checks with abaplint run at the same time in one instance |
| `ecf.templates.folder` | `templates` | The folder with the templates of the installation, for projects whose repository holds none |
| `ecf.ui.folder` | `app/ecf/dist` | The folder with the built UI that the backend serves under `/ui` |
| `ecf.access.testUsers` | not set | `checked`: the mocked users of a developer machine reach a project only like everybody, through its team or a grant. Without it they reach every project |
| `ecf.agents.claude.model` | `claude-opus-5-5` | The model of the agents that run in the backend |
| `ecf.agents.claude.baseUrl` | `https://api.anthropic.com` | Another address that speaks the Claude API, such as a gateway |
| `ecf.agents.claude.fallbackModels` | `["claude-opus-4-8"]` for the default model, none for others | The models a request is passed on to when the model declines it, in order. An empty list: a declined request fails |
| `ecf.agents.claude.effort` | `medium` | The effort the model is asked for: `low`, `medium`, `high`, `xhigh` or `max` |
| `ecf.agents.claude.maxAnswerTokens` | `16000` | The largest single answer ever asked for, in tokens. The cost limit of a step can leave less; the reason of an answer that was cut off says which of the two bounds it hit |
| `ecf.agents.claude.prices` | the prices delivered with ECF | Prices by model, in US dollars per million tokens (`input`, `output`, `cacheWrite`, `cacheRead`), on top of the delivered ones |
| `ecf.agents.claude.retries` | `3` | How often a request the interface did not take is sent again. `0`: never |
| `ecf.agents.claude.workspaceId` | none | The workspace requests are made in, for a key that is not tied to one. An id in the service `ecf-model` comes before this setting, and this setting before `ANTHROPIC_WORKSPACE_ID` |
| `ecf.agents.allow` | everything at `https://api.anthropic.com` | Which agent products, models and addresses may be used, for the installation and per project ([Which data goes where](data-protection.md#restricting-agents)) |
| `ecf.runner.endpoint` | `https://api.anthropic.com` | The address of the model for the agent in the pipeline. Another one has to be named in the workflow as well ([Which data goes where](data-protection.md#another-address-of-the-model-such-as-a-gateway)) |
| `ecf.runner.model` | `claude-sonnet-5-5` | The model the agent in the pipeline is started with |
| `ecf.runner.pipeline`, `ecf.runner.agentPipeline` | `ecf-agent-dispatch.yml`, `ecf-agent.yml` | The files of the workflow ECF starts for an agent, and of the job it calls |
| `ecf.runner.checkPipeline`, `ecf.runner.checkJobPipeline` | `ecf-check-dispatch.yml`, `ecf-check.yml` | The same for the unit tests without a system |
| `ecf.runner.commit`, `ecf.runner.checkCommit` | any pinned commit | The commit of each job this installation expects. ECF then takes a result only from that commit |
| `ecf.runner.repository` | the repository of the project | The repository that holds the two jobs, for an organisation that keeps them in one place |
| `ecf.runner.takingGraceSeconds` | `300` | After how long another instance takes the result of a job that one instance began to take and gave no sign for |

The connections come from services bound to the backend on SAP BTP
([installation guide](installation-btp.md)), and from the environment elsewhere:

| Variable | Meaning |
| --- | --- |
| `CALM_TENANT`, `CALM_REGION`, `CALM_CLIENT_ID`, `CALM_CLIENT_SECRET` | The Cloud ALM tenant and the client of its API service instance |
| `CALM_AUTH_REGION` | The region of the sign-in service of the tenant, where it is not `CALM_REGION` without its number, as `eu10` is for `eu10-004` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_WORKSPACE_ID` | The key for the Claude API, and the workspace for a key that is not tied to one |
| `ECF_GITHUB_APP_ID` | The client id or the App id of the GitHub App |
| `ECF_GITHUB_APP_KEY_FILE`, `ECF_GITHUB_APP_KEY` | The path of the private key of the App, or the key itself |
| `ECF_GITHUB_WEBHOOK_SECRET` | The secret GitHub signs its deliveries with. Without it deliveries are refused and ECF reads at intervals only |
| `ECF_GITHUB_API_URL` | Another address of the GitHub interface than `https://api.github.com` |
| `ECF_ARC1_URL_<NAME>`, `ECF_ARC1_KEY_<NAME>` | The address of ARC-1 for the system `<NAME>`, and the key agents read with |
| `ECF_ARC1_DEPLOY_KEY_<NAME>`, `ECF_SYSTEM_ROLE_<NAME>` | The key deployments write with, and the role of the system: `sandbox` or `development` |
| `ECF_ARC1_DEPLOY_URL_<NAME>` | The address of ARC-1 for deployments, where it differs from the one for reading |
| `ECF_DEVELOPMENT_SIGN_IN` | `network`: with the mocked users, the backend also answers requests from other machines ([development](development.md)) |

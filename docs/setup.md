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
    curl -u system admin: -H 'content-type: application/json' \
      -d '{"projectId":"<id of the Cloud ALM project>"}' \
      http://localhost:4004/odata/v4/admin/connectProject

The work items of the project are then read once a minute. `/odata/v4/admin/ReadingStatus` shows
how far the reading has come. Without credentials the backend starts and reads nothing.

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
when the key is not tied to one workspace. Model, prices and the
address of the interface are settings under `ecf.agents.claude`. What the agent is told is in the
files of the template: adapt `knowledge/system-context.md` to your landscape before you rely on a
review. `/odata/v4/run/AgentCalls` shows every call with its tokens and ECF's estimate of the
cost; a system admin stops all agent steps with `/odata/v4/admin/stopAgents`.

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
of a project) and maps the GitHub accounts of reviewers to persons of ECF (`mapGitAccount`). ECF
reads the pull requests its runs wait for every minute. With `ECF_GITHUB_WEBHOOK_SECRET` set and
the address `/webhooks/github` reachable for GitHub, a delivery makes ECF read at once. A project
keeps its process templates under `.ecf/templates/` in its repository.

## AI review of a pull request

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

## Deployment to the SAP system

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

## Code written by an agent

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

ECF reads the job every 20 seconds (`ecf.git.readJobsEvery`). `ecf.runner` names the model the
agent is started with (`model`, `claude-sonnet-5-5` when not set), the files of the two workflows
(`pipeline`, `agentPipeline`) and, optionally, the commit of the agent workflow this installation
expects (`commit`). `/odata/v4/run/RunnerJobs` holds every job with the address of its run at
GitHub, `/odata/v4/run/Artifacts` the record of every generated change, and for a run of the
agent that returned none, what it left behind (architecture, section 7.12).

## The whole chain from requirement to code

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

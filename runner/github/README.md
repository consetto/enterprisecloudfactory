# Agent jobs on GitHub

What a repository needs so that ECF can have an AI agent generate a change in a job of GitHub
Actions (architecture, sections 7.4 and 7.12; spike SP-4, section 12.6).

## What is installed

On the **default branch** of the repository:

| Path in the repository                     | From                               | What it is                                                                                                       |
| ------------------------------------------ | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ecf-agent.yml`          | `workflows/ecf-agent.yml`          | The job: three checkouts, what the sandbox needs, the pinned agent product, the step program, the stored result. |
| `.github/workflows/ecf-agent-dispatch.yml` | `workflows/ecf-agent-dispatch.yml` | The caller ECF starts. It calls the job pinned by commit and hands the model key over by name.                   |
| `.github/ecf/*.ts`                         | `packages/step-runner/src/*.ts`    | The step program. The job fetches it at the commit of `ecf-agent.yml`.                                           |

## Steps

1. Copy `ecf-agent.yml` and the step program to the default branch and commit.
2. In `ecf-agent-dispatch.yml`, replace `OWNER/REPOSITORY` by the repository and `COMMIT` by the
   full commit of step 1, and commit it. ECF takes a result only from a run that called the job
   by its commit: a branch or a tag there is refused.
3. Add the model key as an Actions secret of the repository: `ANTHROPIC_API_KEY`. A key of an
   organisation that is bound to no workspace needs the id of the workspace as well, as
   `ANTHROPIC_WORKSPACE_ID`.
4. Give the GitHub App of ECF the repository permission "Actions: read and write". The App needs
   no permission for workflows: it starts them and never changes them.
5. After every change to `ecf-agent.yml` or the step program, repeat step 2 with the new commit.

## What the job relies on

- **A machine per job.** The job runs on the machine itself, not in a container on it, and
  changes two protection settings of that machine so that the agent's sandbox can start. GitHub's
  own runners are created for one job and destroyed after it. A runner of your own qualifies only
  when its machine is created for one job as well.
- **Ubuntu.** The two settings are those of Ubuntu's AppArmor. On another system the step
  program tests the sandbox before it starts the agent, and reports when it cannot work.
- **Node 24**, installed by the job, and network access to the package registry for the pinned
  agent product and the offline check, and to the model endpoint.
- **A token that only reads.** The job has `contents: read` and nothing else. ECF commits; the
  agent and the job never write to the repository.

## What the agent can and cannot do there

Its commands run in a sandbox that lets them write into the working copy only and gives them no
network. Its file tools work inside the working copy only. Nothing of the working copy is loaded
as settings, hooks, tool servers or instructions. The model key is not in its environment, and
the folder that holds it does not exist for its commands. Commands can read other files of the
machine; on a machine that exists for this job, these are the files of the job.

The inputs of a workflow run are visible to everyone who can read the Actions of the repository.
ECF sends the task as an input: the role, the requirement and the findings to repair. It never
sends a secret.

## The offline check

The agent may call `ecf-check`. It runs abaplint with the `abaplint.json` of the governing
branch of the project, read from the commit ECF names, not from the branch the agent works on.
A repository without that file gets a check that says so.

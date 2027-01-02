# Jobs on GitHub

What a repository needs so that ECF can have an AI agent generate a change in a job of GitHub
Actions (architecture, sections 7.4 and 7.12; spike SP-4, section 12.6), and run the unit tests
of a commit without an SAP system (section 7.15).

## What is installed

On the **default branch** of the repository:

| Path in the repository                     | From                               | What it is                                                                                                       |
| ------------------------------------------ | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ecf-agent.yml`          | `workflows/ecf-agent.yml`          | The job: three checkouts, what the sandbox needs, the pinned agent product, the step program, the stored result. |
| `.github/workflows/ecf-agent-dispatch.yml` | `workflows/ecf-agent-dispatch.yml` | The caller ECF starts. It calls the job pinned by commit and names the model key for it; it holds no value.      |
| `.github/workflows/ecf-check.yml`          | `workflows/ecf-check.yml`          | The job of the unit tests: the commit as data, the pinned library and transpiler, the tests without network.     |
| `.github/workflows/ecf-check-dispatch.yml` | `workflows/ecf-check-dispatch.yml` | The caller ECF starts for the unit tests. It calls that job pinned by commit and hands over no secret.           |
| `.github/ecf/*.ts`                         | `packages/step-runner/src/*.ts`    | The step programs. Each job fetches them at the commit of its workflow.                                          |
| `.github/ecf/agent-tools/`                 | `tools/agent/`                     | What the agent job installs: the agent product and abaplint, with a lockfile that names every package.           |
| `.github/ecf/check-tools/`                 | `tools/check/`                     | What the job of the unit tests installs: the transpiler and its runtime, with a lockfile.                        |

## Steps

1. Copy `ecf-agent.yml`, the step program and the folder `agent-tools` to the default branch and
   commit.
2. In `ecf-agent-dispatch.yml`, replace `OWNER/REPOSITORY` by the repository and `COMMIT` by the
   full commit of step 1, and commit it. ECF takes a result only from a run that called the job
   of this repository by its commit: a branch or a tag there is refused, and so is a file of the
   same name in another repository.
3. Create the environment `ecf-agent` of the repository (Settings, Environments). Under
   "Deployment branches and tags" choose "Selected branches and tags" and name the default
   branch only. Add the model key as a secret **of this environment**: `ANTHROPIC_API_KEY`. A
   key of an organisation that is bound to no workspace needs the id of the workspace as well,
   as `ANTHROPIC_WORKSPACE_ID`, in the same place. Do not add the key as a secret of the
   repository or of the organisation: every workflow on every branch can read such a secret,
   and whoever may push a branch could send it away. For a private repository, GitHub offers
   secrets of an environment and its limit to branches with the plans Pro, Team and Enterprise,
   not with the plan Free.
4. Give the GitHub App of ECF the repository permission "Actions: read and write". The App needs
   no permission for workflows: it starts them and never changes them.
5. After every change to `ecf-agent.yml` or to what lies under `.github/ecf`, repeat step 2 with
   the new commit.
6. For the unit tests, do steps 1, 2 and 5 with `ecf-check.yml`, `ecf-check-dispatch.yml` and
   the folder `check-tools`. They need no secret and no environment. A template that names only
   `abaplint` among its checks without a system needs neither file: abaplint runs in ECF.

An installation can name the commit of each job it expects, as `ecf.runner.commit` and
`ecf.runner.checkCommit`: ECF then takes a result only from that commit, also when somebody
changes the caller on the default branch. An organisation that keeps the two jobs in one
repository for all names it as `ecf.runner.repository`; the callers then name that repository
after `uses:`, and the environment with the key is still one of the repository the caller runs
in.

## The model key

- **Use a key of its own for the jobs**, in a workspace of its own at the model provider, with a
  spending limit. Whoever may start workflows of the repository by hand can start the caller
  with a task of their own. ECF takes no result from such a run, but the run spends the key.
  The limit bounds that, and the workspace shows it.
- **Where the key is.** At GitHub, in the environment. On the machine of the job, in one file:
  a step of its own writes it there after everything is installed, the agent product reads it
  through its helper, the step program removes the file when the agent has ended, and the job
  removes it once more at its end. The step program refuses to start with a key in its own
  environment. The agent's commands do not see the file or the processes of the job.
- **A new version of the agent product or of a tool** is a change to `package.json` and
  `package-lock.json` in the folder of the tools (`npm install --package-lock-only
  --ignore-scripts` there), and with it a new commit to pin.

- **Another address of the model**, such as a gateway, is written as `model_endpoint` in
  `ecf-agent-dispatch.yml`, and as the setting `ecf.runner.endpoint` in ECF. The job does not
  start when the two differ. Never make it an input of the caller: the key is sent there.

## What the job relies on

- **A machine per job.** The job runs on the machine itself, not in a container on it, and
  changes two protection settings of that machine so that the agent's sandbox can start. GitHub's
  own runners are created for one job and destroyed after it. A runner of your own qualifies only
  when its machine is created for one job as well.
- **Ubuntu.** The two settings are those of Ubuntu's AppArmor. On another system the step
  program tests the sandbox before it starts the agent, and reports when it cannot work.
- **Node 24**, installed by the job, and network access to the package registry for the agent
  product and the offline check, and to the model endpoint. Every package is installed in the
  version and with the checksum its lockfile names, and no script of a package runs but the one
  with which the agent product puts its program in place. The tools of the sandbox (`bwrap`,
  `socat`) come from the package archive of the runner's system.
- **git 2.40 or newer** on the runner: the step program reads the change with the attributes of
  the commit, which older versions cannot do. GitHub's own runners have it.
- **A token that only reads.** The job has `contents: read` and nothing else. ECF commits; the
  agent and the job never write to the repository.

## What the agent can and cannot do there

Its commands run in a sandbox that lets them write into the working copy only and gives them no
network. Its file tools work inside the working copy only, and there not in a git directory.
Nothing of the working copy is loaded as settings, hooks, tool servers or instructions. The
model key is not in its environment, and the folder that holds it does not exist for its
commands. Commands can read other files of the machine; on a machine that exists for this job,
these are the files of the job.

What stands in a git directory tells git which programs to run. The step program therefore
reads the agent's change without the git directory of the working copy: with a copy it took
before the agent started, and with the attributes of the commit. A run in which the
configuration, the hooks or the attributes of git changed returns no change.

The inputs of a workflow run are visible to everyone who can read the Actions of the repository.
ECF sends the task as an input: the role, the requirement and the findings to repair. It never
sends a secret.

## The unit tests without a system

The job of `ecf-check.yml` holds no secret and its token only reads. It checks out the commit as
data and the open-source library `open-abap-core` at a pinned commit, installs the abaplint
transpiler in a pinned version, translates the classes, and runs each test method under
`bwrap` without network and with nothing to write to. Tests that need what only an SAP system
has are reported as not run, with the reason. The job runs on Linux; where `bwrap` is missing or
cannot start, no test is run and the result says so.

The tests are code of the change, and they run in one process with the program that reports
them. So that a change cannot write the result of its own tests, the job lets no JavaScript of
the change into that process. A commit in which a source names `@KERNEL`, with which the
library hands JavaScript to the transpiler, is not translated, and none of its tests run. The
process runs no text as program code; a test that reaches a condition given as text, such as
`LOOP … WHERE (text)`, is reported as not run. The mark that starts every line of the report
is made for each run and is in no file.

## The offline check of the agent

The agent may call `ecf-check`. It runs abaplint with the `abaplint.json` of the governing
branch of the project, read from the commit ECF names, not from the branch the agent works on.
A repository without that file gets a check that says so.

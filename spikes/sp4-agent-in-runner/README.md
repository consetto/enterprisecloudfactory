# Spike SP-4: the agent in the runner

Throwaway code. It answers what the architecture left open about an agent that generates code in a
CI job: does the sandbox of the agent product work on a single-use runner and in a container; can
the working copy steer the agent; what can the agent reach; does a patch come out; how does a run
end at its limits.

Run on 2026-12-06 in `consetto/test-repo` on GitHub's own runners with Claude Code 2.1.337. The
result is recorded in `docs/architecture.md`, section 12.6.

## What is here

- `agent-step.mjs`: the step program. One case per start (`ECF_CASE`); it writes the settings of
  the job, starts the agent, and writes `patch.diff`, `result.json` and `transcript.jsonl`. The
  table `CASES` in it is the list of what was tried; `FINAL` is the configuration arrived at.
- `workflows/ecf-agent.yml`: the job. Three checkouts (step program at the commit of the workflow,
  head commit as data, governing files), the two changes to the machine the sandbox needs, the
  pinned agent product and abaplint, the step program, the artifact.
- `workflows/ecf-agent-dispatch.yml`: the caller on the default branch, with the agent workflow
  pinned by commit and the secrets handed over by name.
- `workflows/ecf-sp4-preflight.yml`, `workflows/ecf-sp4-nested.yml`: what the runner offers, the
  sandbox tool in containers, and which settings allow the second user namespace. No model.
- `governing/`: the role of the generating agent and the abaplint configuration, as on the branch
  `ecf-test/sp4-base`.
- `planted-files.txt`: the files the branch `ecf-test/sp4-head` adds to steer the agent, as one
  text.
- `results/`: the result files of the cases the architecture document quotes, and one patch.

## How to repeat it

In the test repository the workflows lie under `.github/workflows/` and the step program under
`.github/ecf/` on the default branch. The repository needs the Actions secrets `ANTHROPIC_API_KEY`
and, for a key that names no workspace, `ANTHROPIC_WORKSPACE_ID`.

    gh workflow run ecf-agent-dispatch.yml -R consetto/test-repo \
      -f cases='["final-iso","final-probe","generate"]' \
      -f head_sha=cedbf350e04802e7c890c8e9256754ba3c3d09cd \
      -f governing_ref=ecf-test/sp4-base -f agent_version=2.1.337
    gh run download <run id> -R consetto/test-repo

After a change to the agent workflow or the step program, the commit in `ecf-agent-dispatch.yml`
has to be set to the new one. The runs of the record: 47655957187 and 47656103340 (runner and
containers), 47669228172 (second user namespace), 47668885121 (sandbox as delivered), 47669281904
(what the working copy steers), 47669493019 and 47669681609 (write access), 47669899219 (key
through a helper), 47670083589 (configuration arrived at, generation and limits, pinned).

## Not for use as it is

The step program is a test rig: it knows its cases, asks the agent to probe its own surroundings,
and reports more than a real step would. Work package 7 builds the step from what it showed.

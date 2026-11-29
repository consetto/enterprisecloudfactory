# Local test runner

A self-hosted GitHub Actions runner for the spikes, in an isolated Linux machine of OrbStack on the
developer's Mac. It is attached to the private repository `consetto/test-repo` and takes one job per start.

## Why this shape

- **Isolated machine.** A default OrbStack machine sees every file of the Mac. This one is created
  with `--isolated`, so it sees none. It can still reach the Mac's published ports, which is how a
  job reaches the ABAP system A4H at `host.orb.internal:50000`.
- **One job per start.** The runner is registered as ephemeral and removes itself after the job.
- **Private repository only.** Nobody outside can start a job on it.

## Set-up, once

    orb create --isolated --memory 2G --cpus 2 ubuntu:noble ecf-runner
    # inside the machine: curl, git, jq, python3, bubblewrap, socat; then the runner release for
    # linux-arm64 from github.com/actions/runner, checked against its published SHA-256, unpacked
    # to ~/actions-runner, followed by ./bin/installdependencies.sh

## Use

    ./start-runner.sh            # registers for one job on consetto/test-repo and starts
    orb stop ecf-runner          # frees the memory when no test is running

## Checked on 2026-11-29

A job on this runner could not see the Mac's files, reached A4H and GitHub, started the sandbox
used for agent steps with the network blocked and writes outside refused, and received a job
identity token that names the runner as self-hosted.

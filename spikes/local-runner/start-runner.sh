#!/bin/bash
# Starts the local test runner for exactly one job, then it removes itself from the repository.
# Needs: OrbStack with the isolated machine "ecf-runner" (see README.md) and the GitHub CLI signed in.
set -euo pipefail
REPO="${1:-consetto/test-repo}"
orb start ecf-runner >/dev/null 2>&1 || true
TOKEN=$(gh api -X POST "repos/$REPO/actions/runners/registration-token" --jq .token)
orb -m ecf-runner bash -c "cd ~/actions-runner && ./config.sh --unattended --url https://github.com/$REPO --token '$TOKEN' --name ecf-local-\$(date +%s) --labels ecf-local --ephemeral --replace" | grep -E "successfully|Saved|rror" || true
unset TOKEN
(orb -m ecf-runner bash -c "cd ~/actions-runner && setsid nohup ./run.sh > run.log 2>&1 < /dev/null & disown" >/dev/null 2>&1 &)
sleep 6
gh api "repos/$REPO/actions/runners" --jq '.runners[] | "\(.name): \(.status)"'

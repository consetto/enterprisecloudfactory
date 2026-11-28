# Software Factory with Claude — Research Notes

_Last updated: 2026-11-28. Licensing and docs facts were checked against code.claude.com/docs on 2026-11-27._

## Goal

Several requirement authors and several developers share one AI-driven pipeline:

1. A requirement comes in, and the AI writes a **solution proposal**.
2. All developers can review and comment on the proposal.
3. A developer **approves** the concept, and the AI **implements** it and pushes to GitHub.
4. A **reviewer agent** compares the code with the approved spec and recommends changes or approves.
5. A human merges.

This has to run in the cloud, not on developer laptops.

## Recommended architecture

GitHub is the hub. Each agent step is a GitHub Actions job running Claude Code headless via
`anthropics/claude-code-action`, triggered by a GitHub event.

| Stage | Trigger | Agent | Output |
|---|---|---|---|
| Proposal | Issue labeled `ready` | Architect | Proposal PR with `docs/proposals/<issue>-<slug>.md` |
| Iterate | `@claude ...` comment on the proposal PR | Architect | Revised proposal |
| Implement | Proposal PR merged (push to `docs/proposals/**`) or `/implement` comment | Developer | Code PR on branch `ai/impl-<issue>`, linked to the issue and proposal |
| Review | Code PR opened or synchronized | Reviewer (separate run, fresh context) | PR review: approve-recommended or changes-requested, with inline suggestions |
| Fix | `@claude fix ...` comment | Developer | New commits, then review runs again |
| Merge | Human | — | Branch protection requires a human approval |

Design points:

- **The proposal is a PR.** Developers comment on specific lines, approval is a normal GitHub approval, and the approved spec stays versioned in the repo.
- **Only maintainers can start implementation.** Use CODEOWNERS, branch protection, or a protected label.
- **The reviewer is independent of the developer agent.** It only sees the spec and the diff.
- **Agent definitions live in the repo** (`.claude/agents/*.md`, `CLAUDE.md`), so cloud and local sessions behave the same.

### Sketch: review workflow

```yaml
# .github/workflows/ai-review.yml
on:
  pull_request:
    types: [opened, synchronize]
jobs:
  review:
    if: startsWith(github.head_ref, 'ai/impl-')
    runs-on: [self-hosted, sap]
    permissions: { contents: read, pull-requests: write }
    steps:
      - uses: actions/checkout@v4
      - uses: anthropics/claude-code-action@v1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          prompt: |
            Use the reviewer agent. Find the approved proposal linked in the PR
            description under docs/proposals/. Compare the diff against it:
            requirement coverage, deviations, code quality, tests/ATC results.
            Post a PR review: APPROVE-RECOMMENDED or CHANGES-REQUESTED with
            concrete inline suggestions.
```

## Licensing and hosting (from the official docs)

- **You don't install Claude on a server yourself.** The GitHub Action installs Claude Code on the runner for each job. Anthropic-hosted cloud sessions run on Anthropic's infrastructure.
- **Subscription token in the Action:** `claude_code_oauth_token` (from `claude setup-token`) is documented for Pro, Max, Ultra, Team and Enterprise plans. The token is tied to the person who generated it. The docs recommend a **Console API key** for a secret shared across repositories.
- **Legal page:** OAuth or subscription use is "designed to support ordinary use of Claude Code", and usage limits assume "ordinary, individual usage". Shared or org-wide automation should use API keys. The docs contain no explicit ban on using a subscription token in CI. Ask Anthropic sales for a firm answer.
- **Anthropic cloud sessions and scheduled tasks:** available on Team, and on Enterprise with premium seats, and drawn from plan usage. They are not available via Bedrock or Vertex, or with ZDR, HIPAA or CMEK. Network access is None, Limited (allowlist) or Full (internet). **Private or on-prem networks are not documented as reachable.**
- **Self-hosted environments** (public beta, Team and Enterprise, an Owner enables it in the admin console): cloud sessions run on your own infrastructure inside your network, with outbound HTTPS only. They are billed as seat usage and can reach internal systems such as SAP.
- **Bedrock, Vertex and Foundry** (`use_bedrock` / `use_vertex` / `use_foundry`, with OIDC) change only where inference runs and how it is billed. They give **no** network path to SAP.

### Decision

| Use | Auth |
|---|---|
| Shared pipeline (architect, developer and reviewer agents) | Console API key (or Bedrock or Vertex) as a GitHub secret |
| Interactive developer work | Team seats |

## SAP specifics

- **Network:** GitHub-hosted runners and Anthropic cloud sessions can't reach on-prem SAP. Options:
  1. A **self-hosted GitHub runner** (VM or container with ARC-1) inside the network. This is the simplest. The docs don't explicitly mention self-hosted runners for this action, but it runs like any other job step.
  2. **Self-hosted environments** (beta), to stay on seats.
  3. **Git-first ABAP:** agents write abapGit-format files to GitHub only, and the import into SAP happens inside the network via abapGit or gCTS. Only ATC and unit tests need SAP access.
- **Credentials:** a technical SAP user stored as a GitHub secret, limited to the dev system and specific packages.
- **Collisions:** one transport per issue, packages split by team, and `sap-transport-overview` to catch overlaps.
- **Quality gate:** syntax check, activation, ATC and ABAP Unit via ARC-1 in the review job. Run `sap-transport-review` before a transport is released.
- **Grounding:** `bootstrap-system-context` writes `system-info.md` so agents know the release, features and RAP constraints.

## Alternatives to GitHub Actions

- **Claude Code on the web** (claude.ai/code): manual cloud sessions; not event-driven.
- **Claude Agent SDK** in your own service (for example BTP Kyma) listening to webhooks. Choose this if intake is Jira or SAP Cloud ALM, or if you want your own UI and audit trail.
- **Managed Agents** (Claude API): Anthropic hosts the agent loop and sandbox. Reaching SAP still needs a network path.

## References

- claude-code-action source: https://github.com/anthropics/claude-code-action (inputs in `action.yml`, sample workflows in `examples/`)
- GitHub Actions docs: https://code.claude.com/docs/en/github-actions
- Authentication: https://code.claude.com/docs/en/authentication
- Legal and compliance: https://code.claude.com/docs/en/legal-and-compliance
- Claude Code on the web: https://code.claude.com/docs/en/claude-code-on-the-web
- Cloud environments: https://code.claude.com/docs/en/cloud-environments
- Self-hosted environments: https://code.claude.com/docs/en/self-hosted-environments
- Scheduled tasks: https://code.claude.com/docs/en/routines
- Setup in Claude Code: `/install-github-app`

## Open questions

- Where do requirements live: GitHub Issues, Jira, or SAP Cloud ALM?
- Stack: ABAP, CAP/UI5, or both?
- Is abapGit or gCTS available on the target SAP release (needed for git-first)?
- Confirm with Anthropic whether subscription tokens may be used for team CI.

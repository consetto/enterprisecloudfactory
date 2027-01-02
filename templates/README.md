# Process templates

One folder per template. The folder has the name of the template and holds `template.yaml`, with
the files the template refers to beside it, such as the role texts of agents.

The format is described by the schema in `packages/template-schema/template.schema.json`. Point
your editor's YAML support at it to get completion and error marks while you write.

Seven templates are delivered:

| Template             | Starts when                                    | What it does                                                                             |
| -------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `approval-only`      | A requirement is set to "Ready for Approval"   | Follows the requirement to its approval in Cloud ALM. No AI                              |
| `requirement-review` | A requirement is set to "Ready for Approval"   | An AI agent reviews the requirement and ECF writes the review to it                      |
| `code-review`        | A requirement gets the tag `ecf-code-review`   | An AI agent reviews the pull request of the requirement; people approve and merge        |
| `abap-change`        | A requirement gets the tag `ecf-abap-change`   | Checks without a system, AI review, approval, then deployment to the development system  |
| `abap-generate`      | A requirement gets the tag `ecf-abap-generate` | An AI agent writes the change; checks, review, approval and deployment follow            |
| `abap-feature`       | A requirement is set to "Ready for Approval"   | The whole chain: requirement review, design, feature, code, review, approval, deployment |
| `feature-check`      | A feature is set to "Successfully Tested"      | Checks what the transport requests of the feature hold, reviews it, compares it with git |

A project has one template in use for requirements and one for features.

Who may approve in a pull request: a person with the role the approval names (`by`), from an
account a system admin mapped to them. An approval does not count from a person whose own work the
change is: who opened the pull request, wrote one of its commits, started a stage of the run or
answers for one, or started the run. `separation: author` on the approval leaves out only who
opened the pull request, for a team too small for more.

What a review that requests changes does: without a further setting it rejects the stage, as
closing the pull request does. `onChangeRequest: { returnTo: <stage> }` on a gate that a pull
request decides sends such a review back to that stage instead, whose agent reworks what was
reviewed with what the reviewers wrote; `maxRounds` of that stage says how often. The delivered
template `abap-feature` has it for the design, and for the code at the approval of the pull
request, which goes back to the stage of the generating agent. Closing the pull request still
goes where `onReject` says.

`changes` says what happens when the requirement changes while a run is under way: which fields
outdate what a stage found, and whether the run is marked and goes on (`next: continue`, as in the
delivered templates), returns to that stage (`return`), or ends (`stop`). ECF notices a change
within a minute. A requirement that is deleted, withdrawn or moved to another project ends its
runs in every template.

`limits.time` of a step is 14 days at most. A wait for people is a gate, not a step that takes
long.

The delivered template `feature-check` starts when a feature is set to "Successfully Tested" in
Cloud ALM. It checks what the transport requests of the feature hold, in the development system
of the project and as it is there: the syntax check, the unit tests and the ATC. It brings
nothing into the system and takes nothing from git. A check step with `target: transports` is
for a template that starts with a feature. An agent step with `result: transport-review` comes
after it: it reviews the source of those objects against the requirements the feature is linked
to in Cloud ALM, and against their designs where `design` says where they lie, with
`{requirement.displayId}` for the display id of each requirement. It is given the guidelines of
the project as the review of a pull request is: the files under `knowledge`, and the documents
of Cloud ALM under `documents`. Put the rules of your project there, such as its clean core
rules; what the ATC can check of them belongs in the check variant named by `atcVariant`.

A last check step with `target: transports` and `checks: [git]` compares those objects with
the main branch of the repository of the project. `notInGit` says what happens to code the
system holds and git does not have: `fail` blocks; `pull-request` lets ECF open a pull request
with the version of the system, which a person approves and merges, and the check passes. ECF
writes the source of objects git already has and removes deleted ones. A new object has to be
brought to git with abapGit once. Leave the step out for a project without a repository.

`declined` on an agent step that reviews, a requirement, code or a tested feature, says what can
be done when every model declines the review. `person`, the default: a person can review in
place of the agent and continue the run without the AI review, with a note of what they
reviewed and found; the run then says "not reviewed by AI; reviewed by" that person wherever
the review would be shown, and nothing counts as passed by AI. Who can: the role of the next
approval in a pull request, from the stage of the step on; otherwise the role that steers the
run. `fail`: the step stays failed, to be retried, or the run is cancelled. On any other step
`declined` is refused.

`mark: link` on the step that reads the transport requests shows the result on the feature in
Cloud ALM: when the run has ended, ECF adds a link to the feature, named after the time and the
result, that leads to the run. Cloud ALM takes neither a tag nor a comment for a feature. The
installation has to write to Cloud ALM and know its own address (`ecf.publicUrl`). When ECF
later deploys into a transport request of that feature, the check is outdated: ECF adds a
second link that says since when, and the page of the feature offers to check again.

What a run may cost: every agent step names a limit for its cost (`limits.cost`, in US dollars),
and the template names one for a whole run, at its top (`limits: { cost: 25.00 }`). An agent
step starts only while what the run has cost so far and the limit of that step fit; rounds and
steps retried by hand count. A step that is refused says so with the numbers. A process admin
can raise the limit of that one run on its page, and whoever steers the run retries the step. A
template without a limit for the run is held to the limit of the installation
(`ecf.runs.costLimit`), if it has one.

A process admin checks a template with the action `check` and puts it in use for a project with
`activate`, both of the template service. A changed template is a new version: activate it again,
and it applies to runs that start from then on.

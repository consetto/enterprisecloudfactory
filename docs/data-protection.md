# Which data goes where

This page says what ECF sends to which system, what it keeps, and how to restrict it. It describes
the program. What your contracts and your data protection rules allow is for your organisation to
decide.

## What an AI agent is sent

Every agent step sends its material to one address: the one of the model. By default that is
`https://api.anthropic.com`.

| Step | Runs in | Sent to the model |
| --- | --- | --- |
| Review of a requirement | the backend of ECF | Title and description of the requirement, its fields, the text of linked documents, titles of linked work items and links, and, where the template names them, other requirements of the project. Role, criteria and project knowledge of the template. With `sapSystem: read`, what the agent looks up in the SAP system |
| Draft of the design | the backend of ECF | The requirement with its review, files of the repository the agent reads, the project knowledge, remarks of reviewers, and what it looks up in the SAP system |
| Code written by an agent | a job in the pipeline of the repository | The requirement, the design, the project knowledge, findings and remarks to repair, and every file of the repository the agent opens |
| Review of a pull request | the backend of ECF | The change, files of the repository the agent reads, the requirement and the design, and what it looks up in the SAP system |
| Check of a tested feature | the backend of ECF | The source of the objects on the transport requests, the requirements and designs of the feature, and the findings of the system's checks |

What is never sent on purpose: keys, and the names of people. A text a person wrote can hold both.
ECF does not remove personal data from a requirement, a document or a source, and source code can
hold real data, for example in test classes. What an agent reads through ARC-1 is limited by the
user and the settings of ARC-1.

ECF keeps the material of every call, its address, its model and its cost in its own database, with
the run (the page of a run, and the table `AgentInvocations`).

## Other systems

| System | What ECF sends |
| --- | --- |
| Cloud ALM | The review of a requirement as a comment, links, a tag, and features with the summary of their design and the accountable person. Only when writing is switched on |
| GitHub | Designs, generated code, pull requests with their texts, the results of checks. The task of a job travels as an input of its workflow: everybody who can read the workflow runs of the repository can read it |
| SAP systems, through ARC-1 | The objects to deploy, and what is asked when reading and checking |

ECF sends no usage data to its authors or to anybody else.

## Restricting agents

A system admin restricts which agent products, models and addresses may be used, for the
installation and more narrowly for a project, in the configuration:

    { "ecf": { "agents": { "allow": {
      "products": ["Claude", "Claude Code"],
      "models": ["claude-opus-5-5", "claude-opus-4-8", "claude-sonnet-5-5"],
      "endpoints": ["https://api.anthropic.com"],
      "projects": {
        "<id of the project in Cloud ALM>": { "products": ["Claude"] }
      }
    } } } }

- `Claude` is the agent in the backend, `Claude Code` the one that writes code in the pipeline.
- A list that is missing allows everything, except `endpoints`: without it, only
  `https://api.anthropic.com` is allowed. Another address has to be listed before anything is sent
  to it.
- The models include those a declined request is passed on to
  (`ecf.agents.claude.fallbackModels`).
- A project can only be narrower than the installation.
- A step that is not allowed does not start, sends nothing, and says why.

## Another address of the model, such as a gateway

The address has to speak the Claude API. It is set in up to three places:

1. `ecf.agents.claude.baseUrl` for the agents in the backend;
2. `ecf.runner.endpoint` for the agent in the pipeline, and the same address as `model_endpoint` in
   `ecf-agent-dispatch.yml` on the default branch of each repository. The job does not start when
   the two differ. The address is written in the workflow, and not sent with the task, because
   whoever may start a workflow by hand could otherwise have the model key sent to an address of
   their own;
3. `ecf.agents.allow.endpoints`, so that it may be used.

The model key is sent to this address, in the headers `x-api-key` and, by Claude Code, also
`authorization`. No gateway was tested with this version of ECF.

## Licence conditions of the agents

Read on 2027-01-02. The terms of the vendor hold, not this summary.

| Agent | How ECF uses it | Conditions to know |
| --- | --- | --- |
| Claude, through the API | With an API key of your organisation | The [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) apply. They rule out training on the content of customers. [Inputs and outputs are deleted within 30 days](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data) by default, with exceptions the page names, such as content flagged under the usage policy |
| Claude Code, in the pipeline | The unmodified program, installed by the workflow from its package, with an API key of your organisation | The same terms, and [its own page](https://code.claude.com/docs/en/legal-and-compliance): the program is not modified, and use is billed to the owner of the key and not resold. Who runs ECF as a service for other organisations has to read these conditions with care |

ECF takes an API key only. Do not use the personal subscription of a person: the vendor intends
that sign-in for the ordinary use by that person, and the work of a factory has to be billed to,
and answered for by, the organisation (AI-14).

## SAP's API Policy

ECF reads, checks and deploys ABAP objects through [ARC-1](https://github.com/marianfoo/arc-1),
which uses the interfaces of the ABAP Development Tools (ADT) of the SAP system. With
`sapSystem: read`, an AI agent chooses what is looked up there.

[SAP's API Policy](https://help.sap.com/doc/sap-api-policy/latest/en-US/API_Policy_latest.pdf)
(read in version 4.2026a) restricts two things that matter here: the use of interfaces SAP has not
published (section 1.2), and the use of its interfaces by generative AI systems that choose calls
themselves, outside of architectures SAP endorses for that (section 2.2.2). SAP's
[questions and answers](https://d.dam.sap.com/x/UL9AiqH/SAP_API_Policy_FAQ_v1.3_June.pdf) say more
about ADT. Judge before you connect a system whether your use complies, and ask SAP where it is not
clear.

To keep AI agents away from the SAP system, leave `sapSystem: read` out of the steps of your
templates: deployment and checks are then the only calls, and a program makes them. That does not
settle the question of section 1.2: deployment and checks use the ADT interfaces as well. To use
ECF with no call to the system at all, a template needs neither those lookups nor a deployment nor
a system check: `requirement-review` and `code-review` without the line `sapSystem: read`, or
`abap-generate` without that line and without its last stage.

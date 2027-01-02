/**
 * The attacks ECF is tested against (architecture, sections 8.1 and 8.7): for every threat the
 * attacks that were tried, and for every attack the tests that prove it fails. A test is named by
 * its file and its title; `test/unit/security-attacks.test.ts` fails when one of them is gone, so
 * that this list cannot say more than the tests do.
 *
 * `open` names what a threat's control still lacks. Nothing is listed here as covered that is not.
 */

export interface Proof {
  /** The test file, from the root of the repository. */
  readonly file: string;
  /** The title of the test, exactly as the file has it. */
  readonly test: string;
}

export interface Attack {
  readonly attack: string;
  readonly refusedBy: readonly Proof[];
}

export interface Threat {
  readonly id: string;
  /** The threat, in the words of the architecture. */
  readonly threat: string;
  readonly attacks: readonly Attack[];
  /** What is not built or not tested yet. */
  readonly open?: readonly string[];
}

const CORE = 'packages/core/test';
const GITHUB = 'packages/adapter-github/test';
const STEP = 'packages/step-runner/test';
const INTEGRATION = 'test/integration';
const UNIT = 'test/unit';

const proof = (file: string, ...tests: string[]): Proof[] => tests.map((test) => ({ file, test }));

export const THREATS: readonly Threat[] = [
  {
    id: 'system-version-to-git',
    threat:
      'Code that no person approved reaches the protected branch by the check of a tested feature',
    attacks: [
      {
        attack: 'Code changed in the system directly is to get into git by the check',
        refusedBy: proof(
          `${INTEGRATION}/transport-check.test.ts`,
          'opens a pull request with the version of the system, and passes, when the template says so',
          'blocks, and writes nothing to git, when the template says that code not in git fails',
        ),
      },
      {
        attack: 'Code that fails its checks or its review is to get into a pull request of ECF',
        refusedBy: proof(
          `${INTEGRATION}/transport-check.test.ts`,
          'does not compare after a check or a review that blocks: a pull request holds what passed',
        ),
      },
      {
        attack:
          'A version that is not active, which the transport request does not carry, is to get into git',
        refusedBy: proof(
          `${INTEGRATION}/transport-check.test.ts`,
          'does not compare an object with a version that is not active, and does not pass then',
        ),
      },
    ],
    open: [
      'Tried against stand-ins for the system and for git only. That the branch protection of a real repository holds for the pull request of ECF as for every other is the setting of the repository, which ECF reads for the branch of the project and does not set.',
    ],
  },
  {
    id: 'instructing-text',
    threat: 'Text in a work item, file or comment instructs the agent',
    attacks: [
      {
        attack:
          'Code in the system, or a requirement of a feature, tells the agent that reviews a tested feature what to find',
        refusedBy: proof(
          `${INTEGRATION}/transport-check.test.ts`,
          'takes text in the code or the requirement as material: it is fenced, whatever it says',
          'blocks and ends the run when the review finds an error or a criterion that is not met',
        ),
      },
      {
        attack:
          'A guideline of the project in Cloud ALM, which anyone with the right to edit it may have written, tells the agent that reviews a tested feature to let it pass',
        refusedBy: proof(
          `${INTEGRATION}/transport-check.test.ts`,
          'reads documents of Cloud ALM as guidelines that stay material, in the version read',
        ),
      },
      {
        attack: 'A requirement, a comment or a linked document tells the agent what to do',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/review.test.ts`,
            'passes what people wrote as material, never as instruction (CALM-14, AI-09)',
            'reads documents of Cloud ALM that the template names, as guidelines that stay material',
          ),
          ...proof(
            `${CORE}/agents.test.ts`,
            'fences what anyone may have written, and not what the process admin wrote',
          ),
          ...proof(
            'packages/adapter-claude/test/claude-agent.test.ts',
            'uses a new mark for the material of every task',
          ),
        ],
      },
      {
        attack:
          'The title of a document or of a work item carries line breaks, so that what follows reads like the words of the process outside the fence',
        refusedBy: [
          ...proof(
            `${CORE}/agents.test.ts`,
            'keeps the title of a section on its one heading line',
          ),
          ...proof(
            `${INTEGRATION}/review.test.ts`,
            'reads documents of Cloud ALM that the template names, as guidelines that stay material',
          ),
        ],
      },
      {
        attack: 'The code under review tells the reviewing agent to pass it',
        refusedBy: proof(
          `${INTEGRATION}/code-review.test.ts`,
          'hands the agent its rules from the template, the requirement, and the change as material',
        ),
      },
      {
        attack:
          'A file of the working copy configures the agent product, or reads the key of the job',
        refusedBy: proof(
          `${STEP}/agent.test.ts`,
          'requires the sandbox, gives commands no network, and hides the folder of the key',
          'loads nothing of the working copy, asks nobody, and holds the limits',
          'gives the product a small environment without the key or anything else of the job',
        ),
      },
      {
        attack:
          'An agent that was talked into it names a program in the git directory of the working copy or in .gitattributes, which git would run when the step program reads the change: outside the sandbox, with the network',
        refusedBy: [
          ...proof(
            `${STEP}/changes.test.ts`,
            'runs no command the agent named as a filter in the git directory of the working copy',
            'runs no hook and no file watcher the agent set up there',
            'reads files with the attributes of the commit, not with those the agent wrote',
          ),
          ...proof(
            `${STEP}/main.test.ts`,
            'runs no command an agent named as a filter of git, and uses nothing of that run',
            'uses nothing of a run in which the agent wrote a hook or attributes into the git directory',
          ),
          ...proof(
            `${STEP}/agent.test.ts`,
            'refuses the file tools a git directory, at the top of the working copy and below',
          ),
        ],
      },
      {
        attack:
          'The model key is read from the environment of the step program, or from its file after the agent has ended',
        refusedBy: proof(
          `${STEP}/main.test.ts`,
          'lets the agent product fetch the model key from the file, and removes the file when the agent has ended',
          'removes the key file also when the agent product broke off',
          'does not start the agent when its own environment holds a key, under any of its names',
          'hands the agent product no key and nothing else of the job in its environment',
        ),
      },
      {
        attack:
          'A pipeline somebody pushes to a branch reads the model key, or another step of the agent job does',
        refusedBy: proof(
          `${UNIT}/pinned-actions.test.ts`,
          'hand the model key to one step, which only writes it to its file, in a job of the environment of the key',
        ),
      },
      {
        attack: 'A file the agent read pretends that the sandbox is broken',
        refusedBy: proof(
          `${STEP}/outcome.test.ts`,
          'does not take the words of a file the agent read for a broken sandbox',
        ),
      },
      {
        attack:
          'The agent in the backend is talked into writing: to the repository or to the system',
        refusedBy: [
          ...proof(
            `${CORE}/repository-tools.test.ts`,
            'are three, and none of them writes',
            'read nothing that is not a file of the revision',
          ),
          ...proof(
            'packages/adapter-arc1/test/arc1-system.test.ts',
            'offers agents the tools that read, and no other',
            'sends no call for a tool that changes the system, whatever the agent asks',
            'sends no call for the content of a table',
          ),
          ...proof(
            `${UNIT}/sap-systems.test.ts`,
            'never lets an agent read with the key for deployment',
          ),
          ...proof(
            `${INTEGRATION}/review.test.ts`,
            'never touches the system when the template does not allow it',
          ),
        ],
      },
      {
        attack: 'The agent answers with something that is not the result asked for',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/runs.test.ts`,
            'fails when the result is not one of its definition (AI-02)',
          ),
          ...proof(
            `${INTEGRATION}/generation.test.ts`,
            'an answer that is not in the form, or a result that is none',
          ),
          ...proof(`${INTEGRATION}/design.test.ts`, 'fails the step when the answer is no design'),
        ],
      },
    ],
    open: [
      'The review of what the transport requests of a tested feature hold reads source from the system and requirements from Cloud ALM as material, fenced like every material; what a model makes of such text in that review was tried against a stand-in for the model only (COD-18).',
      'That the agent can neither write into a git directory nor read the model key was tried on a runner with the pinned version of the agent product (section 11, point 131), not by a test of ECF: a new version of the product has to be tried again before it is pinned. What ECF itself holds, whatever the product does, is that the step program reads the change without the git directory of the working copy (code review of 2026-12-16, H-6).',
    ],
  },
  {
    id: 'own-pipeline',
    threat: 'A branch rewrites its own pipeline, checks or agent role',
    attacks: [
      {
        attack:
          'The change of an agent touches a pipeline, a template, a role text or the manifest',
        refusedBy: [
          ...proof(
            `${CORE}/change-rules.test.ts`,
            'refuses a change that touches files that govern the process',
            'knows governing files by folder and by name, whatever their case',
            'still refuses a file that governs the process, when a template names one',
          ),
          ...proof(
            `${INTEGRATION}/generation.test.ts`,
            'a change that touches files that govern the process: refused as a whole',
          ),
        ],
      },
      {
        attack:
          'The change adds a .gitattributes in a folder of development objects that marks its files as generated, so that the provider hides their change from the reviewer; or two files whose paths differ only in case',
        refusedBy: proof(
          `${CORE}/change-rules.test.ts`,
          'knows governing files by folder and by name, whatever their case',
          'refuses binary files, an empty change, and a file named twice',
        ),
      },
      {
        attack:
          'The change writes outside the folders of development objects, or to a path that is none',
        refusedBy: [
          ...proof(
            `${CORE}/change-rules.test.ts`,
            'refuses files outside the folders that hold development objects',
            'refuses paths that are no paths of a repository',
            'refuses every other file, also one of the folders of development objects',
          ),
          ...proof(
            `${INTEGRATION}/generation.test.ts`,
            'a change outside the folders of development objects, or with binary files',
          ),
        ],
      },
      {
        attack: 'The branch changes the configuration of its own checks',
        refusedBy: proof(
          `${INTEGRATION}/offline-check.test.ts`,
          'takes its configuration from the protected branch, whatever the change makes of it',
        ),
      },
      {
        attack: 'The branch carries its own templates or agent role',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/git.test.ts`,
            'are those under .ecf/templates/ at the head of its branch, with their files',
            'are refused where a pull request decides and the branch takes changes without one',
          ),
          ...proof(
            `${INTEGRATION}/generation.test.ts`,
            'is handed a task: the role of the template version, the requirement as material, the limits',
          ),
          ...proof(
            `${INTEGRATION}/runs.test.ts`,
            'stays on the version of the template it started with (TPL-02)',
          ),
        ],
      },
      {
        attack:
          'A pipeline other than the pinned one produces the result, or one of the same name in another repository',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/generation.test.ts`,
            'a result of a run that did not call the agent pipeline pinned by its commit',
          ),
          ...proof(
            `${INTEGRATION}/offline-check.test.ts`,
            'take no result that is for another commit, or from a run that did not call the pinned check',
          ),
          ...proof(
            `${GITHUB}/pipelines.test.ts`,
            'tells a workflow called by a branch from one pinned by commit',
          ),
        ],
      },
      {
        attack: 'A template file reaches outside its template',
        refusedBy: proof(
          `${UNIT}/template-source.test.ts`,
          'gives out no file from outside the template, whatever the path or link',
        ),
      },
    ],
    open: [
      'That the ECF App cannot change workflow files is a permission at the git provider, and that runner groups accept only the central workflow is a setting there: the installation guide has to say both, no test of ECF proves them.',
    ],
  },
  {
    id: 'forged-delivery',
    threat: 'Forged or replayed webhook',
    attacks: [
      {
        attack: 'A delivery without a signature, with another secret, or changed after signing',
        refusedBy: [
          ...proof(
            `${GITHUB}/deliveries.test.ts`,
            'is refused without the signature, with another secret, or when one byte differs',
            'is always refused when no secret is configured',
            'is refused when it does not say what it is or cannot be read',
          ),
          ...proof(
            `${INTEGRATION}/git.test.ts`,
            'is taken once, and not at all without the signature',
          ),
        ],
      },
      {
        attack: 'A delivery sent again, a very large one, or very many',
        refusedBy: proof(
          `${INTEGRATION}/git.test.ts`,
          'is taken once, and not at all without the signature',
          'is refused when it is too large or one too many',
        ),
      },
      {
        attack: 'A signed delivery that claims an approval or a merge that did not happen',
        refusedBy: proof(
          `${INTEGRATION}/git.test.ts`,
          'makes ECF read the pull request at once, and what ECF reads decides',
        ),
      },
    ],
  },
  {
    id: 'forged-result',
    threat: 'Forged or replayed result of a job of the pipeline',
    attacks: [
      {
        attack: 'A result for another step, another commit, or from another pipeline',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/generation.test.ts`,
            'a result for another step or another commit',
            'a result of a run that did not call the agent pipeline pinned by its commit',
            'a change for a branch that got another commit while the agent worked',
          ),
          ...proof(`${STEP}/contract.test.ts`, 'is refused with what is wrong with it'),
        ],
      },
      {
        attack:
          'A stored result that was changed, is oversized, or is an archive built to harm the reader',
        refusedBy: [
          ...proof(
            `${GITHUB}/pipelines.test.ts`,
            'refuses what does not match its digest, has none, or is larger than the limit',
          ),
          ...proof(
            `${GITHUB}/zip.test.ts`,
            'refuses an archive whose files hold more than the limit, before unpacking',
            'refuses an entry that unpacks to more than it states',
            'refuses an entry that does not match its checksum',
            'refuses paths that leave the archive, encrypted entries and what is no archive',
            'refuses an archive with more entries than a step stores',
          ),
        ],
      },
      {
        attack: 'A result reported twice, or after the time of its step',
        refusedBy: proof(
          `${INTEGRATION}/runs.test.ts`,
          'takes a result once when it is reported twice at the same moment (NFR-09)',
          'fails when the step runs past its time limit, and takes no late result',
          'carries out nothing for a second delivery of a step that is already taken',
        ),
      },
      {
        attack:
          'A change whose code writes the result of its own unit tests: JavaScript handed to the runtime of the tests, a condition given as text that the runtime runs as code, or printed lines in the form of the report',
        refusedBy: [
          ...proof(
            `${STEP}/check-main.test.ts`,
            'runs nothing of a commit in which a source hands JavaScript to the runtime of the tests',
            'finds such a source also in a folder the commit only links to',
            'starts the tests so that no text is run as program code',
            'writes the mark of the report into no file a test can read',
          ),
          ...proof(
            `${STEP}/unit-tests.test.ts`,
            'is refused when it hands the transpiler JavaScript, however the word is written',
            'takes no line of a test that looked for the mark in the files, the arguments and the environment',
            'loads nothing of the change when it was started without a mark',
          ),
        ],
      },
      {
        attack: 'A change of a run of the agent that hit a limit, passed off as complete',
        refusedBy: proof(
          `${INTEGRATION}/generation.test.ts`,
          'a change of a run that hit a limit: it is kept as evidence and not committed',
        ),
      },
    ],
    open: [
      'A job does not report to ECF: ECF fetches the result from the git provider and checks the pinned pipeline, the step and the commit. The report of the job with its identity token (issuer, audience, expiry, token id) is not built.',
      'The unit tests of a change run in one process with the program that reports them. ECF keeps JavaScript of the change out of that process: it refuses sources that hand JavaScript to the transpiler and starts the process so that no text runs as program code. It relies on the transpiler and its runtime to make of ABAP only what the ABAP says; an error there that lets a change run JavaScript would let it write its own report. The checks of the system after the approval, and before it where a project has a sandbox, do not depend on this (code review of 2026-12-16, M-6).',
    ],
  },
  {
    id: 'abused-approval',
    threat: "A person's or the agent's approval is abused",
    attacks: [
      {
        attack: 'An approval by a program, by an account that is not mapped, or without the role',
        refusedBy: [
          ...proof(
            `${CORE}/pull-request-approval.test.ts`,
            'does not count an account that is not mapped, lacks the role, or is a program',
            'counts a person once, whatever the number of their accounts',
          ),
          ...proof(
            `${INTEGRATION}/git.test.ts`,
            'are mapped to persons by a system admin, with roles that exist',
          ),
        ],
      },
      {
        attack: 'An approval of an earlier commit carried over to a later one',
        refusedBy: [
          ...proof(
            `${CORE}/pull-request-approval.test.ts`,
            'does not count an approval for an earlier commit',
          ),
          ...proof(
            `${INTEGRATION}/git.test.ts`,
            'does not count an approval that was given for an earlier commit',
          ),
          ...proof(
            `${INTEGRATION}/runs.test.ts`,
            'is not taken for a second round: a stage the run returns to needs a new decision',
          ),
        ],
      },
      {
        attack: 'The author approves their own pull request',
        refusedBy: proof(
          `${CORE}/pull-request-approval.test.ts`,
          'does not count the approval of the author',
        ),
      },
      {
        attack:
          'A person approves their own work: with a second account, after pushing a commit to a pull request ECF opened, or after starting the run',
        refusedBy: [
          ...proof(
            `${CORE}/pull-request-approval.test.ts`,
            'does not count an approval from another account of the author',
            'does not count the approval of a person whose own work the change is',
          ),
          ...proof(
            `${INTEGRATION}/git.test.ts`,
            'does not count the approval of a person whose own work the change is',
          ),
        ],
      },
      {
        attack:
          'An approved pull request is pointed at another branch and merged there, so that the gate passes for a change that never reached the branch of the project',
        refusedBy: [
          ...proof(
            `${CORE}/pull-request-approval.test.ts`,
            'decides nothing when it goes into another branch than that of the project',
          ),
          ...proof(
            `${INTEGRATION}/git.test.ts`,
            'is not passed by a pull request that was merged into another branch',
          ),
        ],
      },
      {
        attack: 'ECF, or an agent, approves or merges',
        refusedBy: [
          ...proof(
            `${UNIT}/github-connection.test.ts`,
            'has no operation that merges a pull request',
          ),
          ...proof(
            `${CORE}/pull-request-approval.test.ts`,
            'waits while it is open, also when it is approved: people merge',
          ),
          ...proof(`${INTEGRATION}/runs.test.ts`, 'does not count when ECF wrote the value itself'),
          ...proof(
            `${CORE}/templates.test.ts`,
            'does not take an approval in Cloud ALM for one: nobody knows who gave it (GOV-11)',
          ),
        ],
      },
      {
        attack: 'A person without the role starts a stage, steers a run, or decides a gate in ECF',
        refusedBy: proof(
          `${INTEGRATION}/runs.test.ts`,
          'lets only a person with the role of the stage start it',
          'are the only ones who steer; everyone with a role reads',
        ),
      },
      {
        attack: 'Code reaches the development system without the approval',
        refusedBy: proof(
          `${INTEGRATION}/system-check.test.ts`,
          'deploys the commit people approved and merged, after the approval, on a transport request',
          'deploys only while the work item allows it (DEP-08)',
        ),
      },
    ],
    open: [
      'Separation of duties holds for approvals in a pull request (GOV-02, D61). For an approval in Cloud ALM it cannot be checked: Cloud ALM does not say who changed the field. Who wrote the requirement is not known to ECF either, so that person is not left out.',
      'A commit whose e-mail address belongs to no account of the git provider names nobody: its writer is not left out of the approvers.',
    ],
  },
  {
    id: 'stolen-credential',
    threat: 'Stolen long-lived credential',
    attacks: [
      {
        attack: 'A token of ECF for the git provider is taken and used elsewhere or later',
        refusedBy: proof(
          `${GITHUB}/sign-in.test.ts`,
          'proves itself with a token signed by the private key, dated back a minute and short-lived',
          'asks for a token narrowed to the repository and to the permissions of the work',
        ),
      },
      {
        attack: 'A key is read from a log, an error text or the record of a call',
        refusedBy: [
          ...proof(
            `${GITHUB}/sign-in.test.ts`,
            'refuses a key that is none and an address that is unprotected, without repeating the key',
          ),
          ...proof(
            `${UNIT}/github-connection.test.ts`,
            'says which file it could not read, and nothing of a key',
          ),
          ...proof(
            'packages/adapter-claude/test/claude-agent.test.ts',
            'never puts the key into what it reports',
          ),
          ...proof(
            'packages/adapter-arc1/test/arc1-system.test.ts',
            'says so when ARC-1 cannot be reached, without the key',
            'sends its key only over a protected connection, or on this machine',
          ),
        ],
      },
      {
        attack: 'Another module of the backend signs tokens or speaks to a system on its own',
        refusedBy: [
          ...proof(
            `${UNIT}/github-connection.test.ts`,
            'is the only place that names the address of GitHub or signs a token for it',
          ),
          ...proof(
            `${UNIT}/sap-systems.test.ts`,
            'are reached by one package only: nothing else speaks to ARC-1',
          ),
        ],
      },
    ],
    open: [
      'On SAP BTP the keys are in user-provided services, which every Space Developer of the space can read; the SAP Credential Store, with rotation and a record of who read a key, is not connected. Elsewhere the keys come from the environment of the process.',
      'That the model key of the agent job belongs to an environment only the default branch may use is a setting at the git provider: the guide for the repository says it, no test of ECF proves it. Whoever may start pipelines of the repository by hand can still hand the agent a task of their own and so spend the key; a workspace of its own with a spending limit bounds that (code review of 2026-12-16, H-9).',
    ],
  },
  {
    id: 'poisoned-result',
    threat: 'A poisoned result reaches Cloud ALM',
    attacks: [
      {
        attack:
          'The agent writes markup, a script or a link that Cloud ALM or the pull request would render',
        refusedBy: [
          ...proof(
            `${CORE}/agents.test.ts`,
            'lets nothing an agent wrote become markup (CALM-10)',
            'is escaped where ECF writes it into rich text',
          ),
          ...proof(
            `${CORE}/code-review.test.ts`,
            'keeps every text of the agent as text',
            'writes a code block that the code cannot end, and plain text that stays plain',
          ),
          ...proof(
            `${CORE}/design.test.ts`,
            'keeps a table cell and a list entry on one line, whatever the agent wrote',
          ),
        ],
      },
      {
        attack:
          'The reviewing agent names as the file of a finding a text with line breaks, which would leave its code span and become links, mentions and pictures under the name of ECF',
        refusedBy: [
          ...proof(
            `${CORE}/code-review.test.ts`,
            'keeps a path inside its code span, whatever the path holds',
          ),
          ...proof(
            `${INTEGRATION}/code-review.test.ts`,
            'places a finding only where the reviewed revision has a line',
          ),
        ],
      },
      {
        attack: 'An id that is none is used to write to another address of Cloud ALM',
        refusedBy: proof(
          'packages/adapter-cloud-alm/test/detail-and-writer.test.ts',
          'lets nothing but an id of Cloud ALM into an address',
        ),
      },
      {
        attack: 'Text of an agent is published without saying that an agent wrote it',
        refusedBy: proof(
          `${CORE}/agents.test.ts`,
          'says that an AI agent wrote it, and which one (GOV-07, CALM-12)',
        ),
      },
    ],
  },
  {
    id: 'unapproved-endpoint',
    threat: 'Data leaves to a model endpoint the customer did not approve',
    attacks: [
      {
        attack: 'An agent step uses a product, a model or an address that is not allowed',
        refusedBy: [
          ...proof(
            `${UNIT}/allowed-agents.test.ts`,
            'is everything at the address of the Claude API, when nothing is said',
            'is what the lists of the installation name, with the models a request is passed on to',
            'is narrower for a project, never wider',
          ),
          ...proof(
            `${INTEGRATION}/generation.test.ts`,
            'an agent this project does not allow: no job is started (AI-10)',
          ),
        ],
      },
      {
        attack: 'Somebody starts the workflow by hand to have the model key sent to their address',
        refusedBy: [
          ...proof(
            'packages/step-runner/test/main.test.ts',
            'starts the agent only when the workflow and the task name the same model address',
          ),
          ...proof(
            `${UNIT}/pinned-actions.test.ts`,
            'hand the model key to one step, which only writes it to its file, in a job of the environment of the key',
          ),
        ],
      },
      {
        attack: 'An agent writes a key or a password into a file ECF commits',
        refusedBy: proof(
          `${INTEGRATION}/generation.test.ts`,
          'a change that holds a secret: refused, and the secret is in no reason (COD-16)',
        ),
      },
      {
        attack: 'An agent step runs although a system admin stopped all agents',
        refusedBy: proof(
          `${INTEGRATION}/review.test.ts`,
          'lets no agent step start, and the step is retried when it is lifted',
          'is for system admins',
        ),
      },
      {
        attack: 'A call of a model goes unrecorded, or to a model nobody configured',
        refusedBy: [
          ...proof(
            'packages/adapter-claude/test/claude-agent.test.ts',
            'says what it is, for the record of every invocation (AI-08)',
            'records the model that answered and what both attempts cost',
          ),
          ...proof(`${INTEGRATION}/review.test.ts`, 'is refused when no model is configured'),
          ...proof(
            `${UNIT}/claude-single-importer.test.ts`,
            'is imported by the Claude adapter only',
          ),
        ],
      },
    ],
  },
  {
    id: 'compromised-dependency',
    threat: 'A compromised dependency or image',
    attacks: [
      {
        attack: 'A package ECF builds on is replaced by another under the same name',
        refusedBy: [
          ...proof(
            `${UNIT}/cloud-alm-single-importer.test.ts`,
            'is installed from a released tarball whose hash the lock file pins',
          ),
          ...proof(`${CORE}/architecture.test.ts`, 'imports only its own files and Node built-ins'),
        ],
      },
      {
        attack:
          'A package the agent job installs brings another version of a package it builds on, or runs a script while it is installed',
        refusedBy: proof(
          `${UNIT}/pinned-actions.test.ts`,
          'install packages only from a lockfile that names each with its checksum, and run no script of a package',
        ),
      },
      {
        attack: 'The version tag of an action a pipeline uses is moved to other code',
        refusedBy: [
          ...proof(
            `${UNIT}/pinned-actions.test.ts`,
            'name every action of others by its commit, in the pipelines ECF delivers and in its own',
          ),
        ],
      },
    ],
    open: [
      'The image of the step runner, pinned by digest, is not built: jobs install the agent product and the tools of the checks from a lockfile beside the step program, and the tools of the sandbox from the package archive of the runner.',
      'A bill of materials and provenance for a release are not produced.',
    ],
  },
  {
    id: 'open-surface',
    threat: 'The backend is asked without a sign-in, or by a person without the role',
    attacks: [
      {
        attack:
          'A person with a role reads or does something in a project whose team does not name them: by a list, by a key, over another row, by an operation on a row, by starting a run, or by the numbers of the home page',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/access.test.ts`,
            'is, for a person of a team, what belongs to the projects of that team, in every entity',
            'is nothing for a person no team names, whatever roles they hold',
            'does not show a row of another project by its key, or over a row of it',
            'asks the git provider for the open pull requests of a project only for a person who reaches it',
            'is refused on a row of another project as on a row that is not there',
            'starts no run for a work item of a project the person does not reach',
            'counts for the home page only what the person reaches',
            'keeps no project as the choice of a person who does not reach it',
            'is not decided by anyone but a system admin, and not for something that is no person or no project',
            'stays as it was read last when Cloud ALM does not give the team, and says so',
          ),
          ...proof(
            'test/unit/project-access.test.ts',
            'is known for every entity, by a column the entity has',
            'is known for every operation that belongs to no row',
            'are the only ones: with an identity service nobody reaches a project unchecked',
          ),
        ],
      },
      {
        attack:
          'Someone who may not write to the repository opens a pull request from a fork that names a work item, so that its run takes it for its change',
        refusedBy: [
          ...proof(
            `${CORE}/work-branch.test.ts`,
            'is the only open one that names it and comes from the repository itself',
          ),
          ...proof(
            `${GITHUB}/repository.test.ts`,
            'says when one comes from a fork, also from one that is gone',
          ),
          ...proof(
            `${INTEGRATION}/code-review.test.ts`,
            'takes by itself the open pull request that names its work item',
          ),
        ],
      },
      {
        attack: 'A request without a sign-in, or with a user ECF does not know',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/security.test.ts`,
            'gets nothing from any service: no data, no description of the data, no action',
            'reaches only the addresses that are meant to be open, and none of them tells anything',
          ),
          ...proof(
            `${INTEGRATION}/audit-service.test.ts`,
            'answers the readiness check without sign-in and without detail',
            'does not expose the internal tasks over HTTP',
          ),
          ...proof(`${INTEGRATION}/review.test.ts`, 'leads to the run, and to nothing else'),
        ],
      },
      {
        attack: 'The backend runs on a platform with the users of the configuration file',
        refusedBy: [
          ...proof(
            `${UNIT}/start-up-checks.test.ts`,
            'refuses the development sign-in on a platform',
          ),
          ...proof(
            `${UNIT}/production-profile.test.ts`,
            'signs people in through the identity service, and knows no user of its own',
            'serves no page that lists its services, and carries no database password',
          ),
        ],
      },
      {
        attack:
          'The backend runs on a virtual machine or in a container without the production profile, and is asked from the network with the users of the configuration file',
        refusedBy: [
          ...proof(
            `${UNIT}/start-up-checks.test.ts`,
            'refuses a request from another machine, and one a proxy passed on',
            'is opened for the network only by who says so',
          ),
          ...proof(
            `${INTEGRATION}/security.test.ts`,
            'are signed in only for requests from this machine that no proxy passed on',
          ),
        ],
      },
      {
        attack: 'A person uses what belongs to another role',
        refusedBy: [
          ...proof(
            `${UNIT}/roles.test.ts`,
            'has no service that is open without a role',
            'are the only roles a service asks for',
          ),
          ...proof(`${INTEGRATION}/audit-service.test.ts`, 'shows the record to nobody else'),
          ...proof(
            `${INTEGRATION}/templates.test.ts`,
            'is for process admins, not for system admins',
          ),
          ...proof(
            `${INTEGRATION}/git.test.ts`,
            'is not connected when ECF does not reach it, and not by someone else',
          ),
        ],
      },
      {
        attack: 'A person writes rows directly instead of through an action',
        refusedBy: proof(
          `${INTEGRATION}/security.test.ts`,
          'take no row from anyone: what they show is changed by actions only',
          'do not let a row be written through the row it belongs to',
        ),
      },
      {
        attack: "A person reads what is another person's, or more of a repository than ECF shows",
        refusedBy: [
          ...proof(
            `${INTEGRATION}/run-views.test.ts`,
            'tells a person what waits for them and what failed, and nobody else',
            'keeps what a person chose, per person, and refuses what does not exist',
            'shows a file of the feature as the main branch holds it, with its versions',
          ),
          ...proof(
            `${INTEGRATION}/security.test.ts`,
            'only ever narrows what is shown: a name that is none is no name',
          ),
        ],
      },
      {
        attack:
          'A foreign script, a frame around the UI, or a path that leaves the folder of the UI',
        refusedBy: proof(
          `${INTEGRATION}/security.test.ts`,
          'come with the policy that keeps foreign scripts and frames out',
          'are the files of the UI only: no path leaves its folder',
        ),
      },
    ],
    open: [
      'Who reaches a project follows the team of Cloud ALM at the next reading, not at once: a person taken out of a team sees the project for up to an hour, and for as long as Cloud ALM does not give the team. A system admin can refuse the person at once. That a real identity service names a person by the email address Cloud ALM has for them was not tried on BTP: where it does not, nobody but system admins sees a project until access is granted by hand (code review of 2026-12-16, H-5).',
      'Sign-in through the application router with XSUAA, its CSRF protection and its session handling were used on the first installation on SAP BTP and are tested by no test of ECF: the tests hold the configuration of the router only.',
    ],
  },
  {
    id: 'changed-record',
    threat: 'The audit record is changed afterwards',
    attacks: [
      {
        attack: 'An event is changed, removed, or inserted out of order, in the database itself',
        refusedBy: [
          ...proof(
            `${INTEGRATION}/audit-store.test.ts`,
            'refuses in the database to change, delete or empty the record',
            'refuses in the database an event that does not continue the chain',
            'keeps one chain when many transactions append at the same time',
          ),
          ...proof(
            `${UNIT}/audit-single-writer.test.ts`,
            'is named in the backend by the audit store only',
          ),
        ],
      },
      {
        attack: 'The record is written or changed through a service',
        refusedBy: proof(
          `${INTEGRATION}/audit-service.test.ts`,
          'offers no way to write the record, not even to an auditor',
        ),
      },
    ],
    open: [
      'The owner of the database can remove the newest events, and the shorter chain still verifies (architecture 8.4). Comparing with a copy outside the database comes with release 1.',
    ],
  },
  {
    id: 'foreign-objects',
    threat: 'A deployment changes what does not belong to the change',
    attacks: [
      {
        attack:
          'An object of another package, of another open run, or of another transport request',
        refusedBy: [
          ...proof(
            'packages/abap-deploy/test/deploy.test.ts',
            'writes nothing when an object is in another package in the system',
            'refuses to overwrite a part that was changed since it was read',
            'is refused when another request holds an object it would change or delete',
            'does not delete what an object outside the revision uses',
          ),
          ...proof(
            'packages/abap-deploy/test/plan.test.ts',
            'refuses an object that moved to another package',
          ),
          ...proof(
            `${INTEGRATION}/system-check.test.ts`,
            'refuses to deploy over what another open run has deployed there',
          ),
        ],
      },
      {
        attack:
          'A change brings its own settings of abapGit, or a folder with the name of a package of another project, or an object whose name is a path, so that its objects go where the project has no business',
        refusedBy: [
          ...proof(
            'packages/abapgit/test/abapgit.test.ts',
            'reads by the settings it is given, whatever the files of the revision say',
            'refuses a name of an object or a package that has the form of no name',
            'lets a folder stand for a package of the project only, when it is asked to',
          ),
          ...proof(
            `${INTEGRATION}/system-check.test.ts`,
            'is read from the protected branch: a change cannot send its objects to another package',
            'is a package of the project only, where a folder names its package',
          ),
        ],
      },
      {
        attack:
          'A change is deployed over a version of an object that another change, or a person in the system, wrote since its branch started',
        refusedBy: [
          ...proof(
            'packages/abap-deploy/test/deploy.test.ts',
            'is refused before anything is written',
            'is refused for an object that is written as values, and for an object that is deleted',
          ),
          ...proof(
            `${INTEGRATION}/system-check.test.ts`,
            'refuses to write over a version of an object the change did not start from',
          ),
        ],
      },
      {
        attack: 'A system whose role nobody named is used as a sandbox',
        refusedBy: proof(
          `${UNIT}/sap-systems.test.ts`,
          'do not include a system whose role is not said: ECF does not guess what a sandbox is',
        ),
      },
    ],
  },
  {
    id: 'acting-text',
    threat: 'Text from Cloud ALM or a repository acts in the page of a person',
    attacks: [
      {
        attack:
          'A Markdown file of a pull request carries a script, a picture with an event handler, and a link that runs script',
        refusedBy: proof(
          'test/ui/ui.test.ts',
          'shows a feature with its requirement, its code and versions, and lists the pull requests',
          'is refused nothing by the content security policy',
        ),
      },
      {
        attack:
          'The name of a project, the title of a work item or the details of an audit event carry the braces UI5 reads as a binding',
        refusedBy: proof(
          'test/ui/ui.test.ts',
          'lets a system admin set the installation up, and a process admin activate a template',
          'shows an auditor the audit record: verified, searched, one event in full, and exported',
        ),
      },
    ],
  },
];

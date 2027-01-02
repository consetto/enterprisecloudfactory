namespace ecf;

/**
 * The audit record (requirements GOV-05, architecture AD-15).
 *
 * Rows are written only by the audit module, which computes sequence and hashes with the core
 * domain. On PostgreSQL a trigger refuses every update, delete and truncate of this table
 * (db/postgres/audit-protection.sql). The trigger is a second line of defence; the chain is what
 * proves that the record is intact.
 */
entity AuditEvents {
  key sequence     : Int64;
      time         : Timestamp   not null;
      actorKind    : String(10)  not null;
      actorId      : String(255) not null;
      action       : String(100) not null;
      subjectType  : String(60)  not null;
      subjectId    : String(255) not null;
      /** Canonical JSON of the event's details. */
      details      : LargeString not null;
      previousHash : String(64)  not null;
      hash         : String(64)  not null;
}

/**
 * One row that a transaction locks before it appends to the audit record, so that two appends
 * never read the same predecessor. The row carries no information: the predecessor is always read
 * from AuditEvents itself.
 */
entity AuditChainLock {
  key ID : Integer;
}

/** The outcome of each verification of the audit record. */
entity AuditVerifications {
  key ID           : UUID;
      startedAt    : Timestamp  not null;
      finishedAt   : Timestamp  not null;
      /** Who asked for it: a person, or the system for the scheduled verification. */
      requestedBy  : String(255) not null;
      intact       : Boolean    not null;
      /** Number of events that verified. */
      verified     : Int64      not null;
      /** The newest event of the verified record; empty for an empty record. */
      headSequence : Int64;
      headHash     : String(64);
      /** Where and why the chain breaks; empty when it is intact. */
      brokenAt     : Int64;
      reason       : String(40);
}

/**
 * A Cloud ALM project connected to this installation. Only work items of connected projects are
 * read and stored.
 */
entity Projects {
      /** The id of the project in Cloud ALM. */
  key ID          : String(36);
      name        : String(255) not null;
      /** Whether its work items are read at intervals. A disconnected project keeps its history. */
      active      : Boolean     not null default true;
      connectedAt : Timestamp   not null;
      /** The person who connected it. */
      connectedBy : String(255) not null;
      /** The SAP system the work items of the project are about, by the name the installation gives it (D44). */
      sapSystem   : String(40);
      /**
       * The sandbox of the project: the system a step with the target `sandbox` deploys to. The
       * system above is its development system. Agent steps read the development system where
       * one is named, the sandbox otherwise.
       */
      sandboxSystem : String(40);
      /** The repository of the project at the git provider, as the provider writes its name (D28). */
      repository  : String(200);
      /** The branch governing files are read from and pull requests go to: the default branch of the repository when it was connected. */
      branch      : String(200);
      /** When the team of the project was last read from Cloud ALM in full (NFR-01, D30). */
      teamReadAt  : Timestamp;
      /** Why the last reading of the team failed, or nothing. The team read before it stays. */
      teamProblem : String(500);
}

/**
 * The people of the team of a project in Cloud ALM, as ECF read them last (NFR-01, D30). Who
 * is here reaches the project in ECF, whatever role they hold in the team. Personal data.
 */
entity ProjectTeamMembers {
  key project : Association to Projects;
      /** The email address of the person as Cloud ALM gives it, in lower case. */
  key person  : String(255);
      readAt  : Timestamp not null;
}

/**
 * What a system admin decided about the reach of one person into one project, against or
 * beside the team of Cloud ALM (D30): `granted` to a person who is not in the team, `refused`
 * to one who is. Personal data.
 */
entity ProjectAccessOverrides {
  key project : Association to Projects;
      /** The email address or the name of the sign-in, in lower case. */
  key person  : String(255);
      /** `granted` or `refused`. */
      access  : String(10)  not null;
      setAt   : Timestamp   not null;
      setBy   : String(255) not null;
}

/**
 * An account of the git provider and the person of ECF it belongs to (requirement GOV-11). A
 * system admin maintains the mapping. A review in a pull request counts as a decision only from
 * an account that is here, with the roles written here.
 */
entity GitAccounts {
      /** The id the provider gives the account. It stays when the account is renamed. */
  key accountId : String(40);
      /** The login when the account was mapped, for people. */
      login     : String(100) not null;
      /** The person in ECF, as the sign-in names them. Personal data. */
      person    : String(255) not null;
      /** The roles of ECF this person holds, separated by commas, as the system admin confirms them. */
      roles     : String(200) not null;
      mappedAt  : Timestamp   not null;
      mappedBy  : String(255) not null;
}

/**
 * The pull request of a run (requirements GOV-12, D48), one per run, and what ECF read of it
 * last. It is what the code review of the run reviews and what decides a gate with the channel
 * `pull-request`. ECF reads it at intervals while the run lives.
 */
entity RunPullRequests {
  key run            : Association to Runs;
      repository     : String(200) not null;
      number         : Integer     not null;
      branch         : String(200) not null;
      url            : String(500) not null;
      /** `open`, `merged` or `closed`, as last read. */
      state          : String(10)  not null;
      /** The commit the pull request pointed to when it was last read. */
      headCommit     : String(64)  not null;
      /** The commit its branch left the target at, as far as ECF knows it: what its change is against. */
      baseCommit     : String(64);
      attachedAt     : Timestamp   not null;
      attachedBy     : String(255) not null;
      readAt         : Timestamp;
      /** Why the gate still waits, as of the last reading. */
      note           : String(500);
      /**
       * What the gate still waits for, as of the last reading, for the lists of the UI:
       * `approval`, or `merge` when the pull request is approved and not merged. Nothing when
       * the reading did not say.
       */
      waitsFor       : String(12);
      /**
       * The commit the last code review of the run judged, the stage it ran in, and how it
       * counted: `passed`, `blocked` or `incomplete`. A commit after it sends the run back to
       * that stage. `by-person`: every model declined the review of that commit, and a person
       * continued the run without it; no AI review counted.
       */
      reviewedCommit : String(64);
      reviewStage    : String(60);
      reviewOutcome  : String(12);
      /** The id the provider gave ECF's comment in the pull request, to change it in place. */
      commentId      : String(40);
}

/**
 * The deliveries of the git provider that were accepted, by the id the provider gave each, so
 * that one that is sent again is recognised (requirement NFR-05). Holds nothing of their content.
 */
entity GitDeliveries {
  key ID         : String(100);
      receivedAt : Timestamp not null;
      /** What it was about: `pull-request` or `other`. */
      event      : String(20) not null;
}

/**
 * How far the reading of one kind of work item of one project has come (requirement CALM-02).
 * The row is also what a read locks while it stores its result, so that two reads of the same
 * work items never store over each other.
 */
entity ReadCursors {
  key project             : Association to Projects;
      /** `task` or `feature`. */
  key kind                : String(10);
      /** Change time of the newest work item seen, as Cloud ALM wrote it. Empty before the first read. */
      changedUpTo         : String(40);
      /** When all work items were first stored. Until then nothing counts as a transition. */
      baselineAt          : Timestamp;
      /** Counts the reads that stored a result. A read that finds another number than it started with gives way. */
      revision            : Integer     not null default 0;
      lastAttemptAt       : Timestamp;
      lastSuccessAt       : Timestamp;
      consecutiveFailures : Integer     not null default 0;
      /** Why the last attempt failed; empty after a success. No work item text. */
      lastError           : String(500);
}

/** The last state read of every watched work item (requirement CALM-03). */
entity WorkItemStates {
      /** `task` or `feature`. */
  key kind        : String(10);
      /** The key of the work item in Cloud ALM. */
  key ID          : String(36);
      project     : Association to Projects not null;
      /** The type within the kind, for example `CALMREQU`. */
      type        : String(20)  not null;
      displayId   : String(40)  not null;
      /** Change time as Cloud ALM wrote it. */
      changedAt   : String(40)  not null;
      /** Canonical JSON of the watched fields, in the names of ECF. Holds the id of the assignee, which is personal data. */
      fields      : LargeString not null;
      /** Fingerprint of type, display id and fields. */
      hash        : String(64)  not null;
      firstSeenAt : Timestamp   not null;
      lastSeenAt  : Timestamp   not null;
      // What the lists of the UI show, filter and sort by: taken from the fields at every read.
      title         : String(600);
      status        : String(40);
      subStatus     : String(40);
      approvalState : String(40);
      priority      : Integer;
      /** The id of the assignee in Cloud ALM. Personal data. */
      assignee      : String(255);
      /** Since when a complete reading of the project lacks it: deleted, moved, or no longer shown to ECF (CALM-04). */
      goneAt        : Timestamp;
}

/** When the latest run of each work item started: what the lists of work items join for it. */
view LatestRunStarts as
  select from Runs {
    key kind,
    key workItem,
        max(startedAt) as startedAt : Timestamp
  }
  group by
    kind,
    workItem;

/**
 * The runs that work for a feature, with what the lists of features need of them: the runs
 * that noted the feature, and every other run for the same work item. A change that follows
 * for a requirement belongs to its feature also when its template has no step for the feature.
 */
view FeatureRuns as
  select from RunFeatures as f
  inner join Runs as noted
    on noted.ID = f.run.ID
  inner join Runs as r
    on  r.kind     = noted.kind
    and r.workItem = noted.workItem
  distinct {
    key r.ID        as run,
    key f.feature,
        r.status,
        r.stage,
        r.startedAt,
        r.changedAt
  };

/**
 * What ECF did for a feature, for the lists of features: the runs that work for it, and the
 * runs for the feature itself, as the check of a tested feature. Such a run notes its feature
 * only when its template has a step for that, and it is activity of ECF for the feature either
 * way.
 */
view FeatureActivity as
    select from FeatureRuns {
      key run,
      key feature,
          status,
          stage,
          startedAt,
          changedAt
    }
  union
    select from Runs {
      key ID       as run,
      key workItem as feature,
          status,
          stage,
          startedAt,
          changedAt
    }
    where
      kind = 'feature';

/** When the latest activity of ECF for each feature started. */
view LatestFeatureRunStarts as
  select from FeatureActivity {
    key feature,
        max(startedAt) as startedAt : Timestamp
  }
  group by
    feature;

/**
 * The open pull requests of the repository of a project that go into its branch, as ECF last read
 * them from the git provider: what a person chooses from to attach one to a run (COD-03). ECF
 * reads them again when a person opens the list; nothing else depends on them.
 */
entity OpenPullRequests {
  key project : Association to Projects;
  key number  : Integer;
      title   : String(600) not null;
      /** The branch with the change. */
      branch  : String(200) not null;
      /** Who opened it, by the name at the provider. */
      author  : String(100) not null;
      draft   : Boolean     not null default false;
      readAt  : Timestamp   not null;
}

/**
 * Every pull request ECF's runs worked with: the one each run has now, and those it had
 * before, which were merged when they passed their gate. A pull request that several runs
 * worked with is here once for each.
 */
view AllRunPullRequests as
    select from RunPullRequests {
      key run.ID        as run,
      key number,
          repository,
          branch,
          url,
          state,
          headCommit    as commit,
          attachedAt,
          reviewOutcome,
          false         as past : Boolean
    }
  union all
    select from RunPullRequestsPast {
      key run.ID        as run,
      key number,
          repository,
          branch,
          url,
          'merged'      as state : String(10),
          commit,
          attachedAt,
          null          as reviewOutcome : String(12),
          true          as past : Boolean
    };

/** When each pull request was last attached to a run: the list shows it once, for that run. */
view LatestPullRequestLinks as
  select from AllRunPullRequests {
    key repository,
    key number,
        max(attachedAt) as attachedAt : Timestamp
  }
  group by
    repository,
    number;

/**
 * Every change of a watched field that a read found. Rows are only added; the run engine notes on
 * each what it did with it. The transitions of one work item are in the order of `detectedAt`,
 * because reads of the same work items never overlap. This is what the start of a process
 * template and its approvals in Cloud ALM are matched against.
 */
entity WorkItemTransitions {
  key ID         : UUID;
      kind       : String(10)  not null;
      workItem   : String(36)  not null;
      project    : Association to Projects not null;
      /** ECF's name of the field, or `$appeared` for a work item seen for the first time. */
      field      : String(60)  not null;
      /** JSON of the value before and after. */
      fromValue  : LargeString not null;
      toValue    : LargeString not null;
      /** `ecf` when ECF reads back what it wrote itself, otherwise `external` (CALM-08). */
      origin     : String(10)  not null;
      /** Change time of the work item when the transition was found, as Cloud ALM wrote it. */
      changedAt  : String(40)  not null;
      detectedAt : Timestamp   not null;
      /** When the run engine looked at the transition; empty until then. */
      handledAt  : Timestamp;
      /** What it did: `started-run`, `decided-gate` or `ignored`. */
      outcome    : String(20);
      /** Why it was ignored, in a few words. */
      reason     : String(255);
      /** The run it started, decided for, or was noted on. */
      run        : Association to Runs;
      /** How often looking at it failed. One that fails every time is given up, with the error as the reason. */
      attempts   : Integer default 0;
}

/**
 * What ECF wrote to a work item and expects to read back. A transition to exactly this value of
 * this field is ECF's own and starts nothing (requirement CALM-08).
 */
entity ExpectedWrites {
  key ID        : UUID;
      kind      : String(10)  not null;
      workItem  : String(36)  not null;
      field     : String(60)  not null;
      /** JSON of the value written. */
      value     : LargeString not null;
      writtenAt : Timestamp   not null;
      /** After this time the expectation no longer explains a transition. */
      expiresAt : Timestamp   not null;
      /** When a read met the expectation; empty while it is open. */
      metAt     : Timestamp;
}

/**
 * One version of a process template, as it was loaded and found valid (requirements TPL-01,
 * TPL-02). Never changed afterwards: a run keeps the version it started with.
 */
entity TemplateRevisions {
  key ID            : UUID;
      /** The name of the template. */
      template      : String(60)  not null;
      name          : String(255) not null;
      /** Where it was loaded from: `folder` today, a git repository later. */
      source        : String(20)  not null;
      location      : String(500) not null;
      /** The version: the fingerprint of the template and the files it refers to. With git, the commit. */
      revision      : String(64)  not null;
      schemaVersion : String(40)  not null;
      /** The file as it was loaded. */
      content       : LargeString not null;
      /** The template as canonical JSON, as the run engine reads it. */
      parsed        : LargeString not null;
      /** JSON list of what people must be told about this template, for example D34. */
      notices       : LargeString not null;
      loadedAt      : Timestamp   not null;
      loadedBy      : String(255) not null;
}

/** A file a template version refers to, such as the role of an agent, as it was when loaded. */
entity TemplateFiles {
  key revision : Association to TemplateRevisions;
  key path     : String(255);
      content  : LargeString not null;
      hash     : String(64)  not null;
}

/**
 * A template version in use for the work items of one kind in one project (TPL-03). A newer
 * version replaces the activation; runs that have started stay on theirs.
 */
@assert.unique: {oneTemplatePerObject: [activeKey]}
entity TemplateActivations {
  key ID            : UUID;
      project       : Association to Projects not null;
      revision      : Association to TemplateRevisions not null;
      template      : String(60)  not null;
      /** The kind of work item that drives the runs: `requirement` or `feature`. */
      object        : String(20)  not null;
      active        : Boolean     not null default true;
      activatedAt   : Timestamp   not null;
      activatedBy   : String(255) not null;
      deactivatedAt : Timestamp;
      deactivatedBy : String(255);
      /** What ECF could not verify when the template was activated, for example how the branch is protected (GIT-13). */
      note          : String(1000);
      /** Project and object while active, empty afterwards: the database allows one such row. */
      activeKey     : String(80);
}

/**
 * One execution of a process template for one work item (requirements 7.3). Between two events a
 * run is nothing but this row and the rows below it.
 */
@assert.unique: {oneActiveRunPerWorkItem: [activeKey]}
entity Runs {
  key ID          : UUID;
      project     : Association to Projects not null;
      /** `task` or `feature`. */
      kind        : String(10)  not null;
      workItem    : String(36)  not null;
      displayId   : String(40)  not null;
      template    : String(60)  not null;
      revision    : Association to TemplateRevisions not null;
      /** What people see: `awaiting-step`, `awaiting-decision`, `awaiting-change`, `completed`, and so on. */
      status      : String(20)  not null;
      /** Where the run is, or where it ended. */
      stage       : String(60)  not null;
      round       : Integer     not null;
      /** The step it waits for or that failed. */
      step        : String(60);
      /** Whether the time limit of the gate it waits at has passed. */
      overdue     : Boolean     not null default false;
      /**
       * What a process admin set as the most this run may cost, in US dollars, in place of the
       * limit of its template or of the installation (AI-11). Nothing: that limit holds.
       */
      costLimit   : Decimal(12, 2);
      /** The state of the run as the engine keeps it, as JSON. */
      state       : LargeString not null;
      /** `transition` or `person`. */
      startedBy   : String(255) not null;
      startedAt   : Timestamp   not null;
      endedAt     : Timestamp;
      endReason   : String(20);
      endDetail   : String(500);
      /** When the link to the run was added to its work item in Cloud ALM (VIS-02). */
      linkedAt    : Timestamp;
      /** Fingerprints of the fields of the work item the run works from, as JSON (RUN-05). */
      basis       : LargeString;
      /** Counts the lines of the history. */
      events      : Integer     not null default 0;
      /** Template and work item while the run is active, empty afterwards (RUN-01). */
      activeKey   : String(120);
      /** When the run last moved. What a run waits for, it waits for since then. */
      changedAt   : Timestamp;
      /** The person accountable for the stage the run is in (GOV-04). Personal data. */
      accountable : String(255);
      /**
       * The role that steers the run where it is: `RequirementEngineer` while it works on the
       * requirement alone, `Developer` from the first stage that leaves it (D61).
       */
      steeredBy   : String(20)  not null default 'Developer';
      /**
       * The role of the people who can do what the run waits for: the one the template names
       * for a start or an approval, otherwise the one that steers. Empty when it waits for nobody.
       */
      askedOf     : String(20);
      stages      : Composition of many StageInstances on stages.run = $self;
      steps       : Composition of many StepExecutions on steps.run = $self;
      history     : Composition of many RunEvents on history.run = $self;
      decisions   : Composition of many Decisions on decisions.run = $self;
      // What else belongs to a run, for the views that show it.
      pullRequest      : Association to one RunPullRequests on pullRequest.run = $self;
      pastPullRequests : Association to many RunPullRequestsPast on pastPullRequests.run = $self;
      feature          : Association to one RunFeatures on feature.run = $self;
      jobs             : Association to many RunnerJobs on jobs.run = $self;
      agentCalls       : Association to many AgentInvocations on agentCalls.run = $self;
      artifacts        : Association to many Artifacts on artifacts.run = $self;
      deployments      : Association to many Deployments on deployments.run = $self;
      /** The work item as ECF last read it: its title, for the lists of runs. */
      item             : Association to one WorkItemStates on  item.kind = kind
                                                           and item.ID   = workItem;
}

/** One passage of a run through a stage. A stage a run returns to has one row per round. */
entity StageInstances {
  key ID           : UUID;
      run          : Association to Runs not null;
      stage        : String(60)  not null;
      round        : Integer     not null;
      /** `active`, `awaiting-start`, `awaiting-decision`, `passed`, `rejected`, `superseded` or `ended`. */
      state        : String(20)  not null;
      enteredAt    : Timestamp   not null;
      leftAt       : Timestamp;
      /** The person who answers for what agents wrote in this stage (GOV-04). Personal data. */
      accountable  : String(255);
      gateOpenedAt : Timestamp;
      /** When the gate becomes overdue; empty without a time limit. */
      gateDueAt    : Timestamp;
      overdueAt    : Timestamp;
}

/** One attempt to carry out one step (RUN-03). */
entity StepExecutions {
  key ID           : UUID;
      run          : Association to Runs not null;
      stage        : String(60)  not null;
      round        : Integer     not null;
      step         : String(60)  not null;
      attempt      : Integer     not null;
      /** The step type, with the place for an agent step: `agent:backend`, `check`, ... */
      executor     : String(40)  not null;
      /**
       * `pending`: to be carried out. `running`: an instance of the backend is at it. `waiting`:
       * the work continues elsewhere and reports back. Then `succeeded`, `failed`, or `withdrawn`
       * when the run no longer wants the result.
       */
      state        : String(12)  not null;
      timeLimitMs  : Integer     not null;
      /** When it was last handed to the queue, and how often. */
      dispatchedAt : Timestamp   not null;
      dispatches   : Integer     not null default 1;
      startedAt    : Timestamp;
      /** Written at intervals by the instance that runs the step, so that its death is noticed. */
      heartbeatAt  : Timestamp;
      /** When the time limit runs out. Set when the execution starts. */
      dueAt        : Timestamp;
      endedAt      : Timestamp;
      /** JSON of the values the step returned for later steps. Never a secret (RUN-10). */
      outputs      : LargeString;
      /** For steps that check: `passed`, `blocked` or `incomplete`. */
      checks       : String(12);
      summary      : String(1000);
      /** Why it failed or was withdrawn. */
      reason       : String(1000);
}

/** The history of a run: every line the engine noted, in order (RUN-03). */
entity RunEvents {
  key run       : Association to Runs;
  key sequence  : Integer;
      time      : Timestamp   not null;
      /** For example `stage.entered`, `step.dispatched`, `gate.decided`. */
      what      : String(40)  not null;
      stage     : String(60);
      round     : Integer;
      step      : String(60);
      attempt   : Integer;
      /** `person`, `system` or `agent`, and who. */
      actorKind : String(10)  not null;
      actorId   : String(255) not null;
      details   : LargeString not null;
}

/** A decision at a gate (GOV-01). */
entity Decisions {
  key ID        : UUID;
      run       : Association to Runs not null;
      stage     : String(60)  not null;
      round     : Integer     not null;
      /** `approved` or `rejected`. */
      outcome   : String(10)  not null;
      /** `cloud-alm`, `pull-request` or `ecf`. */
      channel   : String(20)  not null;
      /** Who decided. In Cloud ALM that cannot be read today; the row then says so (GOV-11). Personal data. */
      person    : String(255) not null;
      /** The exact revision decided on, where the channel has one (GOV-12). */
      revision  : String(100);
      comment   : String(2000);
      time      : Timestamp   not null;
      /** The transition this decision was read from, when it came from Cloud ALM. */
      evidence  : Association to WorkItemTransitions;
}

/**
 * One call of an AI agent for a step (requirement AI-08): what was asked of which model, what it
 * cost, and how it ended. Written for every call, also for one that gave no answer.
 */
entity AgentInvocations {
  key ID               : UUID;
      run              : Association to Runs not null;
      stage            : String(60)  not null;
      round            : Integer     not null;
      step             : String(60)  not null;
      attempt          : Integer     not null;
      product          : String(60)  not null;
      /** The model that was asked, and the one that answered: another one when the request was passed on. */
      model            : String(100) not null;
      answeredBy       : String(100);
      endpoint         : String(255) not null;
      /** Fingerprints of the instructions, and of everything the agent was given to read. */
      instructionsHash : String(64)  not null;
      inputsHash       : String(64)  not null;
      /** JSON list of what the agent was given: title, size, and whether it was untrusted material. No content. */
      inputs           : LargeString not null;
      /** `answered`, or why there was no answer: `declined`, `over-budget`, `no-answer`, `overdue`, `unavailable`, `invalid`. */
      outcome          : String(20)  not null;
      reason           : String(1000);
      /** The category the model gave for declining, where it gave one: `cyber` for example. */
      declinedAs       : String(60);
      inputTokens      : Integer;
      outputTokens     : Integer;
      /** ECF's estimate in US dollars, from the tokens and the configured prices. Not an invoice. */
      cost             : Decimal(12, 6);
      costLimit        : Decimal(12, 6) not null;
      /** The provider's identifier of the request. */
      requestId        : String(100);
      /** How many requests the call took: one without tools, one per turn with them. */
      requests         : Integer;
      /** The SAP system the agent could look things up in, and how many lookups it made (D44). */
      sapSystem        : String(40);
      lookups          : Integer;
      startedAt        : Timestamp   not null;
      endedAt          : Timestamp   not null;
      toolCalls        : Composition of many AgentToolCalls on toolCalls.invocation = $self;
}

/**
 * One lookup an agent made in an SAP system (AI-08, D44): which tool, what it asked for, and how
 * much came back. Not what came back: source of the system is not kept here.
 */
entity AgentToolCalls {
  key invocation : Association to AgentInvocations;
  key sequence   : Integer;
      tool       : String(60)   not null;
      /** JSON of what the agent asked for, cut to 2000 characters. */
      input      : String(2000) not null;
      /** How many characters the system returned. */
      characters : Integer      not null;
      failed     : Boolean      not null;
      at         : Timestamp    not null;
}

/**
 * A result of a step that is kept (requirement TPL-09): here, in the database of ECF. Later
 * stores are git and Cloud ALM documents.
 */
entity Artifacts {
  key ID          : UUID;
      run         : Association to Runs not null;
      stage       : String(60)  not null;
      round       : Integer     not null;
      step        : String(60)  not null;
      /** What it is, by the name of its result definition: `requirement-review`, `code-review`. */
      kind        : String(60)  not null;
      /** The result as canonical JSON. */
      content     : LargeString not null;
      hash        : String(64)  not null;
      /** Whether an AI agent wrote it (GOV-07), and in which call. */
      aiGenerated : Boolean     not null;
      invocation  : Association to AgentInvocations;
      createdAt   : Timestamp   not null;
}

/**
 * What ECF wrote to a work item for a run: a comment, a link, a tag. Kept so that a comment is
 * changed in place and nothing is written twice (requirements VIS-02, VIS-08, CALM-11).
 */
@assert.unique: {oncePerRunAndStage: [
  run,
  stage,
  kind
]}
entity Publications {
  key ID           : UUID;
      run          : Association to Runs not null;
      stage        : String(60)  not null;
      /** `comment`, `link` or `tag`. */
      kind         : String(10)  not null;
      workItemKind : String(10)  not null;
      workItem     : String(36)  not null;
      /** The id the work item system gave what was written, where it gives one. */
      externalId   : String(100);
      writtenAt    : Timestamp   not null;
      changedAt    : Timestamp;
}

/**
 * A pull request a run worked with before the one it has now. A run has one pull request at a
 * time: when a pull request passes its gate by being merged and the run goes on, as the design's
 * does before code is written, it is kept here, and the run is free for the next.
 */
entity RunPullRequestsPast {
  key ID         : UUID;
      run        : Association to Runs not null;
      repository : String(200) not null;
      number     : Integer     not null;
      branch     : String(200) not null;
      url        : String(500) not null;
      /** The stage whose gate it passed, and the commit that was approved and merged. */
      stage      : String(60)  not null;
      commit     : String(64)  not null;
      /** The commit its branch left the target at: what the approved change is against. */
      baseCommit : String(64);
      attachedAt : Timestamp   not null;
      attachedBy : String(255) not null;
      retiredAt  : Timestamp   not null;
}

/**
 * The feature of Cloud ALM a run works for (requirement SOL-06): transport requests and
 * deployments hang on features there. One per run.
 */
entity RunFeatures {
  key run              : Association to Runs;
      /** The id and the display id of the feature in Cloud ALM, and its title when it was set. */
      feature          : String(36)  not null;
      displayId        : String(40)  not null;
      title            : String(600) not null;
      /**
       * `created`: ECF created it for the requirement. `taken`: a person had linked it.
       * `named`: a developer chose it among several. `itself`: the run is for a feature.
       */
      origin           : String(10)  not null;
      setAt            : Timestamp   not null;
      setBy            : String(255) not null;
      /** When ECF set it to "in implementation", once code of the run was on a transport request. */
      implementationAt : Timestamp;
      /** What could not be written to the feature, for people. */
      note             : String(500);
      /** When the link to the run and its id were added to the feature (VIS-02, VIS-03). */
      linkedAt  : Timestamp;
}

/**
 * A job ECF started in a pipeline of the git provider, for a step an agent carries out in the
 * runner (architecture, section 7.4). One per attempt of a step. ECF reads the run of the
 * pipeline at intervals and takes the result once: the change, committed, and the pull request.
 */
entity RunnerJobs {
      /** `<run>:<stage>:<round>:<step>:<attempt>`: the attempt this job is for. */
  key stepKey     : String(200);
      /** `agent`: an agent generates. `unit-tests`: the tests of a revision run without a system. */
      kind        : String(12)  not null default 'agent';
      run         : Association to Runs not null;
      stage       : String(60)  not null;
      round       : Integer     not null;
      step        : String(60)  not null;
      attempt     : Integer     not null;
      repository  : String(200) not null;
      /** The branch the change goes to. It need not exist before the first change. */
      branch      : String(200) not null;
      /** The branch pull requests go to, and the commit its governing files were read from. */
      target      : String(200) not null;
      governing   : String(64)  not null;
      /** The commit the agent works on. */
      headCommit  : String(64)  not null;
      /** The pipeline that was started, the id the provider gave its run, and its address. */
      pipeline    : String(200) not null;
      pipelineRun : String(40);
      url         : String(500);
      /**
       * `starting`: about to be started. `started`: the provider runs it. `taking`: an instance
       * of the backend is taking its result. `taken`: the result counted. `failed`: the step
       * failed. `abandoned`: the run no longer wanted the result.
       */
      state       : String(12)  not null;
      startedAt   : Timestamp   not null;
      readAt      : Timestamp;
      endedAt     : Timestamp;
      /** The commit ECF wrote with the change, once it has. Makes taking the result repeatable. */
      commit      : String(64);
      /** The task as it was sent, and its hashes for the record of the invocation (AI-08). */
      task        : LargeString not null;
      model       : String(100) not null;
      costLimit   : Decimal(12, 6) not null;
      note        : String(1000);
      /** When ECF asked the provider to end the job because a system admin stopped all agents. */
      stoppedAt   : Timestamp;
}

/**
 * One deployment of a commit of a run to an SAP system (requirements DEP-05, DEP-06), with what
 * the system checks found. The newest that succeeded says what the system holds of the run: the
 * next deployment of the run works against it, and so does the review's comparison with the
 * system.
 */
entity Deployments {
  key ID         : UUID;
      run        : Association to Runs not null;
      stage      : String(60)  not null;
      round      : Integer     not null;
      step       : String(60)  not null;
      /** The name the installation gives the system, and its role: `sandbox` or `development`. */
      system     : String(40)  not null;
      role       : String(12)  not null;
      /** The commit that was deployed, and the one the deployment worked against. */
      commit     : String(64)  not null;
      base       : String(64)  not null;
      /**
       * The commit people approved, where the one that was deployed is a later one of the target
       * branch: it holds the approved change together with another that was deployed before.
       */
      approvedCommit : String(64);
      rootPackage : String(40) not null;
      /** `deployed`, `unchanged`, `refused` or `failed`. */
      outcome    : String(12)  not null;
      /** How the step counted: `passed`, `blocked` or `incomplete`. */
      checks     : String(12)  not null;
      transport  : String(20);
      /** The report as canonical JSON: per object and per check. */
      report     : LargeString not null;
      /** Whether this brought the sandbox back to what it held before the run's check (DEP-10). */
      restores   : Boolean     not null default false;
      startedAt  : Timestamp   not null;
      endedAt    : Timestamp   not null;
}

/**
 * The objects a run has deployed to a system and that the system still holds from it (RUN-13).
 * While the run lives, no other run deploys another version of such an object there. After the
 * run it says what the run left in the system.
 */
entity DeployedObjects {
  key system      : String(40);
  key type        : String(4);
  key name        : String(120);
  key run         : Association to Runs;
      /** The commit the object was deployed from, and a fingerprint of its files there. */
      commit      : String(64) not null;
      fingerprint : String(64) not null;
      /** `created`, `changed` or `deleted`: what the run did to it against where its branch started. */
      change      : String(10) not null;
      deployedAt  : Timestamp  not null;
}

/**
 * The transport request of a work item in a system (requirement DEP-07): created by ECF, or
 * named by a developer, for example the one Cloud ALM created for the feature. A work item
 * keeps it over its runs while it is open.
 */
entity WorkItemTransports {
      /** `task` or `feature`. */
  key kind     : String(10);
  key workItem : String(36);
  key system   : String(40);
      request  : String(20)  not null;
      /** `ecf`: ECF created it. `named`: a person named it. */
      source   : String(10)  not null;
      setAt    : Timestamp   not null;
      setBy    : String(255) not null;
}

/**
 * A check of a tested feature, each time a run makes one (requirements COD-18, D65): what it
 * covers, and whether ECF wrote into one of its transport requests since. A check is outdated
 * from the moment a deployment of ECF writes an object into a request the check covers: the
 * request then carries code the check did not see. A later check of the feature is a row of
 * its own, and current.
 */
entity FeatureChecks {
  key ID               : UUID;
      run              : Association to Runs not null;
      /** The feature in Cloud ALM. */
      feature          : String(36) not null;
      system           : String(40) not null;
      /** When the check began to read the system. What was written before, it saw. */
      startedAt        : Timestamp  not null;
      /** When the check kept its record. Empty while it runs, and for one that did not get that far. */
      checkedAt        : Timestamp;
      /** The record of the check among the artifacts of the run. */
      record           : UUID;
      /** When a deployment of ECF wrote into a request of the check. Empty: the check is current. */
      outdatedAt       : Timestamp;
      /** The run whose deployment wrote. */
      outdatedBy       : UUID;
      outdatedRequest  : String(20);
      /** The objects that deployment wrote, as JSON: a list of `TYPE NAME`. */
      outdatedObjects  : LargeString;
      /** When ECF said so on the feature in Cloud ALM, with a link. Empty: not yet, or ECF may not write there. */
      outdatedLinkedAt : Timestamp;
}

/** The transport requests a check of a tested feature covers: how the checks of a request are found. */
entity FeatureCheckTransports {
  key check   : Association to FeatureChecks;
  key request : String(20);
      system  : String(40) not null;
}

/** When the latest check of each feature kept its record. */
view LatestFeatureChecks as
  select from FeatureChecks {
    key feature,
        max(checkedAt) as checkedAt : Timestamp
  }
  where
    checkedAt is not null
  group by
    feature;

/** Settings of the installation that a system admin changes while it runs. */
entity Settings {
  key name      : String(60);
      value     : String(500) not null;
      changedAt : Timestamp   not null;
      changedBy : String(255) not null;
}

/**
 * Whether the connections of the installation take the key ECF has for them, as last asked
 * (RUN-16). Holds nothing of a key.
 */
entity KeyChecks {
  /** `cloudAlm`, `git`, `model`, the name of an SAP system, or that name with `-deploy`. */
  key name      : String(60);
      /** Why the key is refused. Nothing: it is taken. */
      problem   : String(500);
      /** Since when the answer is what it is. */
      since     : Timestamp not null;
      checkedAt : Timestamp not null;
}

/**
 * What a person chose for the UI (requirements D58): kept per user, so that it follows them to
 * another browser. Nothing here grants or decides anything.
 */
entity UserSettings {
  key user      : String(255);
      /** `device`, `light`, `dark`, `contrast-black` or `contrast-white`. */
      theme     : String(20)  not null default 'device';
      /** The project the views are scoped to, or none for all projects. */
      project   : String(36);
      /** Which notifications the person wants: something waits for them, a run they answer for failed, a time limit is close. */
      notifyWaiting : Boolean not null default true;
      notifyFailed  : Boolean not null default true;
      notifyDue     : Boolean not null default true;
      changedAt : Timestamp   not null;
}

/**
 * What a person has seen of their notifications (requirements D58). A notification is not kept:
 * it is read from the state of a run. This only says which of them are no longer new.
 */
entity NotificationsSeen {
  key user   : String(255);
  key run    : UUID;
      /** `waiting`, `failed`, `due` or `outdated`. */
  key kind   : String(12);
      /** The state that was seen: since when the run waited, when its time limit ends, or when its check went outdated. */
      since  : String(40);
      seenAt : Timestamp not null;
}

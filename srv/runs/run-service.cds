using {ecf} from '../../db/schema';

/**
 * Runs for the people who follow and steer them (requirements 7.3).
 *
 * Everyone with a role of ECF reads, in the projects they reach: those whose team in Cloud ALM
 * names them, or that a system admin granted them (NFR-01, D30; `srv/access`). A system admin
 * reaches every project. Those whose turn it is steer a run: requirement engineers
 * while it works on the requirement alone, developers from the first stage that leaves it
 * (RUN-04, D61). Nobody decides a gate here: a decision comes through the channel the template
 * names.
 */
@requires: [
  'Viewer',
  'RequirementEngineer',
  'Developer',
  'Reviewer',
  'ProcessAdmin',
  'SystemAdmin',
  'Auditor'
]
service RunService {

  @readonly
  entity Runs       as
    projection on ecf.Runs {
      *,
      /**
       * What the run waits for from a person, in words, or nothing. An approval with a pull
       * request is given there, and the gate passes when the pull request is approved and
       * merged: the reading of the pull request notes what it still waits for, and what is
       * asked follows it. The same words as in the list of pull requests.
       */
      case
        when status = 'awaiting-start' then 'Start the stage'
        when status = 'awaiting-decision'
         and (pullRequest.waitsFor = 'merge' or pullRequest.note like '%approved and not merged%')
        then 'Merge the pull request'
        when status = 'awaiting-decision' and pullRequest.state = 'merged'
        then 'Approve the merged pull request'
        when status = 'awaiting-decision' and pullRequest.number is not null
        then 'Approve and merge'
        when status = 'awaiting-decision' then 'Approve'
        when status = 'awaiting-change'   then 'Push a commit'
        when status = 'failed'            then 'Repair the failed step'
        when status = 'paused'            then 'Resume the run'
      end                               as asked       : String(40),
      /** The status in words: the same words in the lists of runs, requirements and features. */
      case status
        when 'awaiting-start'    then 'Waits to be started'
        when 'awaiting-step'     then 'In work'
        when 'running'           then 'In work'
        when 'awaiting-decision' then 'Waits for approval'
        when 'awaiting-change'   then 'Waits for a change'
        when 'failed'            then 'Needs attention'
        when 'paused'            then 'Paused'
        when 'completed'         then 'Done'
        when 'stopped'           then 'Stopped'
        else status
      end                               as statusText  : String(40),
      /** The kind of the work item, and how the run ended, in words. */
      case kind
        when 'task'    then 'Requirement'
        when 'feature' then 'Feature'
        else kind
      end                               as kindText    : String(20),
      // `substring` counts from 0 here, as in OData: the first letter large, the rest as it is.
      upper(substring(endReason, 0, 1)) || replace(substring(endReason, 1), '-', ' ')
                                        as endReasonText : String(40),
      /** The role of the people who can do that, as people read it. */
      case askedOf
        when 'RequirementEngineer' then 'Requirement Engineer'
        when 'ProcessAdmin'        then 'Process Admin'
        when 'SystemAdmin'         then 'System Admin'
        else askedOf
      end                               as askedOfText : String(30),
      case
        when status in ('awaiting-start', 'awaiting-decision', 'awaiting-change', 'failed', 'paused')
        then true else false
      end                               as waiting     : Boolean,
      /**
       * Whether the run waits for the person who asks: they are accountable for its stage, or
       * hold the role that can act. A filter on it is answered for the signed-in user.
       */
      false                             as forMe       : Boolean,
      coalesce(changedAt, startedAt)    as since       : Timestamp,
      /** 1 red, 2 amber, 3 green, 0 none: how the status is coloured. */
      case
        when status = 'failed' or overdue = true then 1
        when status in ('awaiting-start', 'awaiting-decision', 'awaiting-change', 'paused') then 2
        when status = 'completed' then 3
        else 0
      end                               as statusColour : Integer,
      /** The title of the work item, as ECF last read it: the lists search, filter and sort by it. */
      item.title                        as title,
      // Filled for each read, not kept in the database.
      virtual null                      as detail      : String(1000),
      virtual null                      as workItemUrl : String(500),
      virtual null                      as dueAt       : Timestamp,
      virtual null                      as canPause    : Boolean,
      virtual null                      as canResume   : Boolean,
      virtual null                      as canCancel   : Boolean,
      virtual null                      as canRetry    : Boolean,
      virtual null                      as canStartStage : Boolean,
      virtual null                      as canAttach   : Boolean,
      virtual null                      as canName     : Boolean,
      virtual null                      as hasChange   : Boolean,
      /** What the calls of agents of the run have cost so far, in US dollars. Read with one run. */
      virtual null                      as costSpent   : Decimal(12, 2),
      /**
       * The same in words, as the page of the run shows it: "at most" where a job of an agent
       * did not say what it cost and counts with its limit.
       */
      virtual null                      as costText    : String(60),
      /** What the run may cost: set for it, or from its template, or from the installation. */
      virtual null                      as costLimitNow : Decimal(12, 2),
      virtual null                      as canRaiseCost : Boolean,
      /**
       * Whether the person who asks can continue the run without the AI review: it failed at a
       * review every model declined, the template allows it, and they hold the role. Read with
       * one run.
       */
      virtual null                      as canContinueWithoutReview : Boolean
    }
    excluding {
      state,
      activeKey,
      item
    }
    actions {
      // Pause, resume, cancel and retry are for the role that steers the run where it is; the
      // service refuses the other of the two.
      @requires: ['RequirementEngineer', 'Developer']
      action pause()      returns Runs;
      @requires: ['RequirementEngineer', 'Developer']
      action resume()     returns Runs;
      @requires: ['RequirementEngineer', 'Developer']
      action cancel()     returns Runs;
      /** Runs the failed step again, as a new attempt. */
      @requires: ['RequirementEngineer', 'Developer']
      action retry()      returns Runs;
      /**
       * Starts the stage the run waits in, for a stage that needs an accountable person. Whoever
       * calls this answers for what agents write in the stage, and must hold the role the
       * template names for it (RUN-11, GOV-04).
       */
      action startStage() returns Runs;
      /**
       * Attaches a pull request of the project's repository to the run: the one its code review
       * reviews and its gates wait for, also one a person wrote (COD-03). A run has one.
       */
      @requires: 'Developer'
      action attachPullRequest(number : Integer not null) returns Runs;
      /**
       * Names the transport request for the work item of the run in a system of its project:
       * the one Cloud ALM created for the feature, or one a person chose (DEP-07). `role` says
       * in which system: `development` when not given, or `sandbox`.
       */
      @requires: 'Developer'
      action nameTransport(request : String(20) not null, role : String(12)) returns Runs;

      /**
       * Names the feature of Cloud ALM this run works for, among those linked to its
       * requirement, by its display id. Needed when several are linked.
       */
      @requires: 'Developer'
      action nameFeature(feature : String(40) not null) returns Runs;
      /**
       * The change of the run for the diff view: the files of its pull request at the reviewed
       * commit, each before and after, and what the checks and the review found, as JSON.
       */
      function change() returns LargeString;
      /**
       * Raises what this run may cost, in US dollars (AI-11). An agent step that was refused
       * for the limit can be retried then. The limit of a run is raised, never lowered.
       */
      @requires: 'ProcessAdmin'
      action raiseCostLimit(limit : Decimal(12, 2) not null) returns Runs;

      /**
       * Continues a run without the AI review of the step it failed at, when every model
       * declined that review (COD-08). For the role that approves at the next gate: of the next
       * approval in a pull request, or, where the approval is given in Cloud ALM or none
       * follows, the role that steers the run. The step counts as continued by that person,
       * never as reviewed or passed by AI, and where the review would be shown stands "not
       * reviewed by AI; reviewed by" them, with the note. Refused for a step that failed for
       * another reason, which is retried, and where the template says `declined: fail`.
       *
       * @param note What the person reviewed and found: 10 to 2000 characters.
       */
      action continueWithoutReview(note : String(2000) not null) returns Runs;
    };

  /**
   * The open pull requests a person can attach to a run of a project (COD-03): those of its
   * repository that go into its branch. Read for one project, named in the filter, and read
   * again from the git provider when the last reading is older than some seconds.
   */
  @readonly
  @cds.search: {title, branch, author}
  entity OpenPullRequests as
    projection on ecf.OpenPullRequests {
      key project.ID as project,
      key number,
          title,
          branch,
          author,
          draft
    };

  /** The pull request of each run, as ECF read it last, and the commit its review judged. */
  @readonly
  entity PullRequests as
    projection on ecf.RunPullRequests {
      *,
      case state
        when 'open'   then 'Open'
        when 'merged' then 'Merged'
        when 'closed' then 'Closed'
        else state
      end as stateText : String(20)
    };

  /** The feature of Cloud ALM each run works for. */
  @readonly
  entity RunFeatures as projection on ecf.RunFeatures;

  /** The pull requests a run worked with before the one it has now, such as the design's. */
  @readonly
  entity PastPullRequests as projection on ecf.RunPullRequestsPast;

  /** The jobs agents worked in for a run, in the pipeline of the git provider. */
  @readonly
  entity RunnerJobs as
    projection on ecf.RunnerJobs {
      *,
      // The codes of ECF in a readable form: the first letter large, the hyphens as spaces.
      upper(substring(kind, 0, 1)) || replace(substring(kind, 1), '-', ' ') as kindText : String(60),
      upper(substring(state, 0, 1)) || replace(substring(state, 1), '-', ' ') as stateText : String(60)
    }
    excluding {
      task
    };

  /** Every deployment of a run to an SAP system, with what the system checks found. */
  @readonly
  entity Deployments as
    projection on ecf.Deployments {
      *,
      case role
        when 'development' then 'Development system'
        when 'sandbox'     then 'Sandbox'
        else role
      end as roleText : String(40),
      upper(substring(outcome, 0, 1)) || replace(substring(outcome, 1), '-', ' ') as outcomeText : String(60),
      upper(substring(checks, 0, 1)) || replace(substring(checks, 1), '-', ' ') as checksText : String(60)
    };

  /** What runs have deployed to which system and the system still holds from them (RUN-13). */
  @readonly
  entity DeployedObjects as projection on ecf.DeployedObjects;

  /** The transport request of a work item in a system (DEP-07). */
  @readonly
  entity Transports as projection on ecf.WorkItemTransports;

  @readonly
  entity Stages     as
    projection on ecf.StageInstances {
      *,
      upper(substring(state, 0, 1)) || replace(substring(state, 1), '-', ' ') as stateText : String(60)
    };

  @readonly
  entity Steps      as
    projection on ecf.StepExecutions {
      *,
      upper(substring(state, 0, 1)) || replace(substring(state, 1), '-', ' ') as stateText : String(60),
      upper(substring(checks, 0, 1)) || replace(substring(checks, 1), '-', ' ') as checksText : String(60)
    };

  @readonly
  entity History    as
    projection on ecf.RunEvents {
      *,
      upper(substring(what, 0, 1)) || replace(substring(what, 1), '-', ' ') as whatText : String(60)
    };

  @readonly
  entity Decisions  as
    projection on ecf.Decisions {
      *,
      upper(substring(outcome, 0, 1)) || replace(substring(outcome, 1), '-', ' ') as outcomeText : String(60),
      upper(substring(channel, 0, 1)) || replace(substring(channel, 1), '-', ' ') as channelText : String(60)
    };

  /** Every call of an AI agent: which model, what it cost, how it ended (AI-08). */
  @readonly
  entity AgentCalls   as
    projection on ecf.AgentInvocations {
      *,
      upper(substring(outcome, 0, 1)) || replace(substring(outcome, 1), '-', ' ') as outcomeText : String(60)
    }
    excluding {
      // What the agent was given is not shown here: a step that works in a pipeline keeps the
      // whole task there, with the text of the requirement.
      inputs
    };

  /** The results that steps produced and ECF keeps, such as a requirement review. */
  @readonly
  entity Artifacts    as
    projection on ecf.Artifacts {
      *,
      upper(substring(kind, 0, 1)) || replace(substring(kind, 1), '-', ' ') as kindText : String(60)
    };

  /** What ECF wrote to work items for a run. */
  @readonly
  entity Publications as projection on ecf.Publications;

  /** What the changes read from Cloud ALM meant for runs. */
  @readonly
  entity Transitions as projection on ecf.WorkItemTransitions;

  /** The kinds of work item a run is started for: what the dialog of `start` offers. */
  @readonly
  @cds.persistence.skip
  entity WorkItemKinds {
    key code : String(10);
        name : String(40);
  }

  /** The roles an SAP system has for a project: what the dialog of `nameTransport` offers. */
  @readonly
  @cds.persistence.skip
  entity SystemRoles {
    key code : String(12);
        name : String(40);
  }

  /**
   * The states a run has in ECF, in the words every list uses: what the filters of the lists
   * of runs, requirements and features offer.
   */
  @readonly
  @cds.persistence.skip
  entity RunStates {
    key name : String(40);
  }

  /**
   * Starts a run for a work item by hand, with the template that is active for it: for a work
   * item that was in its state before ECF looked, or whose run has ended.
   */
  @requires: ['RequirementEngineer', 'Developer']
  action start(kind : String(10) not null, workItem : String(36) not null) returns Runs;

  /** The projects of the installation, by name, for the lists of runs. */
  @readonly
  entity Projects   as
    projection on ecf.Projects {
      key ID,
          name,
          repository,
          branch
    };

  /** The work items ECF has read, to choose one to start a run for. */
  @readonly
  entity WorkItems  as
    projection on ecf.WorkItemStates {
      key kind,
      key ID,
          displayId,
          type,
          project.name as project,
          /** The id of the project, by which ECF decides who sees the work item. */
          project.ID   as projectId
    }
    where goneAt is null;

  /**
   * The requirements ECF has read from the connected projects, each with what ECF did for it
   * last (requirements D58). The names of Cloud ALM's codes are kept here, in one place.
   */
  @readonly
  entity Requirements as
    select from ecf.WorkItemStates as w
    left join ecf.LatestRunStarts as l
      on  l.kind     = w.kind
      and l.workItem = w.ID
    left join ecf.Runs as r
      on  r.kind      = w.kind
      and r.workItem  = w.ID
      and r.startedAt = l.startedAt
    {
      key w.ID,
          w.displayId,
          w.title,
          w.project,
          w.status,
          w.subStatus,
          w.approvalState,
          w.priority,
          w.assignee,
          w.lastSeenAt,
          /**
           * The status in words: the finer one where Cloud ALM gives it. The names are Cloud
           * ALM's: the first five as the tenant itself returned them on 2026-12-26 (analytics,
           * Requirements), the others as SAP's description of the Tasks API names them.
           */
          case coalesce(w.subStatus, w.status)
            when 'CREATED'                 then 'In Refinement'
            when 'IN_PLANNING'             then 'In Planning'
            when 'TO_BE_APPROVED'          then 'In Approval'
            when 'IN_REALIZATION'          then 'In Realization'
            when 'NOT_PLANNED'             then 'Not Planned'
            when 'APPROVED_FOR_DEPLOYMENT' then 'To Be Tested'
            when 'SUCCESSFULLY_TESTED'     then 'Successfully Tested'
            when 'CONFIRMED'               then 'Confirmed'
            when 'BLOCKED'                 then 'Blocked'
            when 'CIPREQUOPEN'             then 'Open'
            when 'CIPREQUINP'              then 'In Progress'
            when 'CIPREQUBLK'              then 'Blocked'
            when 'CIPREQUCLOSE'            then 'Done'
            when 'CIPREQUNO'               then 'Not Relevant'
            // A code ECF has no name for, in a readable form: `SOME_CODE` as "Some code".
            else upper(substring(coalesce(w.subStatus, w.status), 0, 1))
              || lower(replace(substring(coalesce(w.subStatus, w.status), 1), '_', ' '))
          end                                        as statusText   : String(60),
          case w.approvalState
            when 'READY_4_APPR' then 'Ready for Approval'
            when 'APPROVED'     then 'Approved'
            when 'REJECTED'     then 'Rejected'
            when 'NO_APPR_REQ'  then 'No Approval Required'
            else upper(substring(w.approvalState, 0, 1))
              || lower(replace(substring(w.approvalState, 1), '_', ' '))
          end                                        as approvalText : String(60),
          case w.priority
            when 10 then 'Very High'
            when 20 then 'High'
            when 30 then 'Medium'
            when 40 then 'Low'
          end                                        as priorityText : String(20),
          /** The latest run for the requirement, where ECF worked on it. */
          r.ID                                       as run          : UUID,
          r.status                                   as runStatus,
          r.stage                                    as runStage,
          coalesce(r.changedAt, r.startedAt)         as runSince     : Timestamp,
          case when r.ID is null then false else true end as ecfActivity : Boolean,
          /** Whether a run for it is not ended. */
          case
            when r.ID is null then false
            when r.status in ('completed', 'stopped') then false
            else true
          end                                        as ecfOpen      : Boolean,
          /** What ECF does with it, in plain words. */
          case r.status
            when 'awaiting-start'    then 'Waits to be started'
            when 'awaiting-step'     then 'In work'
            when 'running'           then 'In work'
            when 'awaiting-decision' then 'Waits for approval'
            when 'awaiting-change'   then 'Waits for a change'
            when 'failed'            then 'Needs attention'
            when 'paused'            then 'Paused'
            when 'completed'         then 'Done'
            when 'stopped'           then 'Stopped'
          end                                        as ecfState     : String(40),
          /** 1 red, 2 amber, 3 green, 0 none. */
          case
            when r.status = 'failed' then 1
            when r.status in ('awaiting-start', 'awaiting-decision', 'awaiting-change', 'paused') then 2
            when r.status = 'completed' then 3
            else 0
          end                                        as ecfColour    : Integer,
          // Filled for each read.
          virtual null                               as url          : String(500)
    }
    where
          w.kind = 'task'
      and w.type = 'CALMREQU'
      and w.goneAt is null
    actions {
      /**
       * What the page of a requirement shows, as JSON: what Cloud ALM says, where the
       * requirement stands in ECF, the latest review, the features and the runs.
       */
      function page() returns LargeString;
    };

  /**
   * The features ECF has read from the connected projects, each with what ECF did for it last
   * (requirements D58). A feature has the runs that work for it, those of its requirements,
   * and the runs for the feature itself, as its check when it was tested.
   */
  @readonly
  entity Features as
    select from ecf.WorkItemStates as w
    left join ecf.LatestFeatureRunStarts as l
      on l.feature = w.ID
    left join ecf.FeatureActivity as r
      on  r.feature   = w.ID
      and r.startedAt = l.startedAt
    // The check that holds for the feature: its latest one.
    left join ecf.LatestFeatureChecks as lc
      on lc.feature = w.ID
    left join ecf.FeatureChecks as c
      on  c.feature   = w.ID
      and c.checkedAt = lc.checkedAt
    {
      key w.ID,
          w.displayId,
          w.title,
          w.project,
          w.status,
          w.priority,
          w.assignee,
          w.lastSeenAt,
          // The names are Cloud ALM's: its list of feature statuses (FeatureStatus of the
          // Features API), read from the tenant on 2026-12-26. It has these seven.
          case w.status
            when 'CREATED'                 then 'In Specification'
            when 'NOT_PLANNED'             then 'Not Planned'
            when 'IN_REALIZATION'          then 'In Implementation'
            when 'IN_TESTING'              then 'In Testing'
            when 'SUCCESSFULLY_TESTED'     then 'Successfully Tested'
            when 'APPROVED_FOR_DEPLOYMENT' then 'Ready for Production'
            when 'CONFIRMED'               then 'Deployed'
            // A code ECF has no name for, in a readable form: `SOME_CODE` as "Some code".
            else upper(substring(w.status, 0, 1))
              || lower(replace(substring(w.status, 1), '_', ' '))
          end                                        as statusText   : String(60),
          case w.priority
            when 10 then 'Very High'
            when 20 then 'High'
            when 30 then 'Medium'
            when 40 then 'Low'
          end                                        as priorityText : String(20),
          /** The latest run that works for the feature. */
          r.run                                      as run          : UUID,
          r.status                                   as runStatus,
          r.stage                                    as runStage,
          coalesce(r.changedAt, r.startedAt)         as runSince     : Timestamp,
          case when r.run is null then false else true end as ecfActivity : Boolean,
          case
            when r.run is null then false
            when r.status in ('completed', 'stopped') then false
            else true
          end                                        as ecfOpen      : Boolean,
          /**
           * Whether a deployment of ECF wrote into a transport request of the feature since its
           * latest check: what the check found no longer holds (COD-18).
           */
          case when c.outdatedAt is null then false else true end as checkOutdated : Boolean,
          // While nothing is under way for the feature, an outdated check is what there is to
          // say of it: "Done" would read as a check that passed and holds.
          case
            when c.outdatedAt is not null and r.status in ('completed', 'stopped') then 'Check outdated'
            when r.status = 'awaiting-start'    then 'Waits to be started'
            when r.status = 'awaiting-step'     then 'In work'
            when r.status = 'running'           then 'In work'
            when r.status = 'awaiting-decision' then 'Waits for approval'
            when r.status = 'awaiting-change'   then 'Waits for a change'
            when r.status = 'failed'            then 'Needs attention'
            when r.status = 'paused'            then 'Paused'
            when r.status = 'completed'         then 'Done'
            when r.status = 'stopped'           then 'Stopped'
          end                                        as ecfState     : String(40),
          case
            when r.status = 'failed' then 1
            when c.outdatedAt is not null and r.status in ('completed', 'stopped') then 2
            when r.status in ('awaiting-start', 'awaiting-decision', 'awaiting-change', 'paused') then 2
            when r.status = 'completed' then 3
            else 0
          end                                        as ecfColour    : Integer,
          virtual null                               as url          : String(500)
    }
    where
          w.kind = 'feature'
      and w.goneAt is null
    actions {
      /**
       * What the page of a feature shows, as JSON: what Cloud ALM says, its requirements, the
       * files changed for it, its pull requests and where it is deployed.
       */
      function page()                                             returns LargeString;
      /**
       * One file of the feature as JSON: its source as the main branch holds it, and the
       * commits that changed it.
       */
      function file(path : String(500) not null)                  returns LargeString;
      /** The source of a file of the feature at one commit, as JSON. */
      function version(path : String(500) not null,
                       commit : String(64) not null)              returns LargeString;
    };

  /**
   * The pull requests of ECF's runs (requirements D58), each once, for the run it was last
   * attached to: with the work item, the state of the checks and what is asked of whom.
   */
  @readonly
  entity PullRequestList as
    select from ecf.AllRunPullRequests as p
    inner join ecf.LatestPullRequestLinks as l
      on  l.repository = p.repository
      and l.number     = p.number
      and l.attachedAt = p.attachedAt
    inner join ecf.Runs as r
      on r.ID = p.run
    {
      key p.run,
      key p.number,
          p.repository,
          p.branch,
          p.url,
          p.state,
          p.commit,
          p.attachedAt,
          p.past,
          r.displayId,
          r.project,
          r.stage,
          /** Open ones first in a list sorted by this. */
          case p.state when 'open' then 0 when 'merged' then 1 else 2 end as stateOrder : Integer,
          case p.state
            when 'open'   then 'Open'
            when 'merged' then 'Merged'
            when 'closed' then 'Closed'
            else p.state
          end                                        as stateText   : String(20),
          case p.state when 'open' then 2 when 'merged' then 3 else 0 end as stateColour : Integer,
          /** How the last checks of ECF on it counted. */
          case p.reviewOutcome
            when 'passed'     then 'Passed'
            when 'blocked'    then 'Blocked'
            when 'incomplete' then 'Incomplete'
            // A person continued the run without the review every model declined.
            when 'by-person'  then 'No AI review'
          end                                        as checksText  : String(20),
          case p.reviewOutcome
            when 'passed'  then 3
            when 'blocked' then 1
            when 'incomplete' then 2
            when 'by-person' then 2
            else 0
          end                                        as checksColour : Integer,
          /** What the run asks of a person now, for the pull request it has now. */
          case
            when p.past = true then null
            when r.status = 'awaiting-decision'
             and (r.pullRequest.waitsFor = 'merge'
               or r.pullRequest.note like '%approved and not merged%')
            then 'Merge the pull request'
            when r.status = 'awaiting-decision' and r.pullRequest.state = 'merged'
            then 'Approve the merged pull request'
            when r.status = 'awaiting-decision' then 'Approve and merge'
            when r.status = 'awaiting-change'   then 'Push a commit'
            when r.status = 'failed'            then 'Repair the failed step'
            when r.status = 'awaiting-start'    then 'Start the stage'
            when r.status = 'paused'            then 'Resume the run'
          end                                        as asked       : String(40),
          /** The role of the people who can do that (the run records it). */
          case
            when p.past = true then null
            else r.askedOf
          end                                        as askedOf     : String(20),
          case
            when p.past = true then null
            when r.askedOf = 'RequirementEngineer' then 'Requirement Engineer'
            when r.askedOf = 'ProcessAdmin'        then 'Process Admin'
            when r.askedOf = 'SystemAdmin'         then 'System Admin'
            else r.askedOf
          end                                        as askedOfText : String(30),
          /** The title of the work item of the run, as ECF last read it. */
          r.item.title                               as title,
          // Filled for each read.
          virtual null                               as runUrl      : String(200)
    };

  /**
   * Who is signed in, with which roles of ECF, and what they chose for the UI: the UI shows it
   * and nothing depends on it.
   */
  function me() returns {
    id      : String(255);
    roles   : many String(20);
    /** `device`, `light`, `dark`, `contrast-black` or `contrast-white`. */
    theme   : String(20);
    /** The project the views are scoped to, or nothing for all projects. */
    project : String(36);
    /** Which notifications the person wants. */
    notifyWaiting : Boolean;
    notifyFailed  : Boolean;
    notifyDue     : Boolean;
    /**
     * The address that ends the session of the person, where the application router keeps one;
     * nothing on a developer machine.
     */
    signOut       : String(40);
  };

  /**
   * Keeps what the signed-in person chose for the UI (requirements D58). A notification switch
   * that is not named stays as it is.
   */
  action saveSettings(theme : String(20) not null,
                      project : String(36),
                      notifyWaiting : Boolean,
                      notifyFailed : Boolean,
                      notifyDue : Boolean) returns {
    theme         : String(20);
    project       : String(36);
    notifyWaiting : Boolean;
    notifyFailed  : Boolean;
    notifyDue     : Boolean;
  };

  /**
   * The notifications of the signed-in person now (requirements D58, RUN-06): something waits
   * for them, a run they answer for failed, a time limit is close. Read from the state of the
   * runs; one is gone when its run has moved on. And: the check of a tested feature they answer
   * for is outdated, until the feature is checked again (COD-18).
   */
  function notifications() returns many {
    run       : UUID;
    /** `waiting`, `failed`, `due`, `outdated`, or `key` for a system admin. */
    kind      : String(12);
    /** For `outdated`: the feature whose check it is. */
    feature   : String(36);
    displayId : String(40);
    title     : String(600);
    text      : String(40);
    detail    : String(1000);
    since     : String(40);
    dueAt     : String(40);
    overdue   : Boolean;
    /** Whether the person has seen it in this state. */
    seen      : Boolean;
  };

  /** Notes that the signed-in person has seen their notifications. Returns how many were new. */
  action notificationsSeen() returns Integer;

  /**
   * The numbers of the home page, for the person who asks, in the project the request is scoped
   * to: the runs that wait for them, that wait for anybody, that are not ended, that failed,
   * and the requirements.
   */
  function overview() returns {
    forMe              : Integer;
    waiting            : Integer;
    active             : Integer;
    failed             : Integer;
    /** The requirements ECF has read, and those with a run that is not ended. */
    requirements       : Integer;
    requirementsInWork : Integer;
    /** The same for features. */
    features           : Integer;
    featuresInWork     : Integer;
    /** The pull requests of ECF's runs, and those that are open. */
    pullRequests       : Integer;
    pullRequestsOpen   : Integer;
  };
}

/**
 * Work the system does by itself to move runs. Not reachable over HTTP.
 */
@protocol: 'none'
service RunTasks {
  /** One step execution to carry out, delivered by the queue. */
  event dispatchStep {
    execution : UUID;
  }

  /** The scheduled sweep over everything runs wait for. */
  event sweep {}

  /** The scheduled question to every connection whether it takes the key of ECF (RUN-16). */
  event checkKeys {}

  /** The scheduled marking of the features whose check has ended, in Cloud ALM. */
  event markFeatures {}

  /** The scheduled reading of the pull requests of the runs that live. */
  event readPullRequests {}

  /** The scheduled reading of the jobs agents work in, in the pipelines of the git provider. */
  event readRunnerJobs {}
}

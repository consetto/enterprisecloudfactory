using {ecf} from '../../db/schema';

/**
 * Runs for the people who follow and steer them (requirements 7.3).
 *
 * Everyone with a role of ECF reads. A contributor starts, pauses, resumes, cancels and retries
 * (RUN-04). Nobody decides a gate here: a decision comes through the channel the template names.
 */
@requires: [
  'Viewer',
  'Contributor',
  'Approver',
  'ProcessOwner',
  'Administrator',
  'Auditor'
]
service RunService {

  @readonly
  entity Runs       as
    projection on ecf.Runs {
      *
    }
    excluding {
      state,
      activeKey
    }
    actions {
      @requires: 'Contributor'
      action pause()      returns Runs;
      @requires: 'Contributor'
      action resume()     returns Runs;
      @requires: 'Contributor'
      action cancel()     returns Runs;
      /** Runs the failed step again, as a new attempt. */
      @requires: 'Contributor'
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
      @requires: 'Contributor'
      action attachPullRequest(number : Integer not null) returns Runs;
    };

  /** The pull request of each run, as ECF read it last, and the commit its review judged. */
  @readonly
  entity PullRequests as projection on ecf.RunPullRequests;

  @readonly
  entity Stages     as projection on ecf.StageInstances;

  @readonly
  entity Steps      as projection on ecf.StepExecutions;

  @readonly
  entity History    as projection on ecf.RunEvents;

  @readonly
  entity Decisions  as projection on ecf.Decisions;

  /** Every call of an AI agent: which model, what it cost, how it ended (AI-08). */
  @readonly
  entity AgentCalls   as projection on ecf.AgentInvocations;

  /** The results that steps produced and ECF keeps, such as a requirement review. */
  @readonly
  entity Artifacts    as projection on ecf.Artifacts;

  /** What ECF wrote to work items for a run. */
  @readonly
  entity Publications as projection on ecf.Publications;

  /** What the changes read from Cloud ALM meant for runs. */
  @readonly
  entity Transitions as projection on ecf.WorkItemTransitions;

  /**
   * Starts a run for a work item by hand, with the template that is active for it: for a work
   * item that was in its state before ECF looked, or whose run has ended.
   */
  @requires: 'Contributor'
  action start(kind : String(10) not null, workItem : String(36) not null) returns Runs;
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

  /** The scheduled reading of the pull requests of the runs that live. */
  event readPullRequests {}
}

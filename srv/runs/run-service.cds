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
    };

  @readonly
  entity Stages     as projection on ecf.StageInstances;

  @readonly
  entity Steps      as projection on ecf.StepExecutions;

  @readonly
  entity History    as projection on ecf.RunEvents;

  @readonly
  entity Decisions  as projection on ecf.Decisions;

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
}

using {ecf} from '../../db/schema';

/**
 * What an administrator does to connect Cloud ALM: choose the projects ECF works in, and see how
 * the reading of their work items is doing.
 */
@requires: 'Administrator'
service AdminService {

  @readonly
  entity Projects      as projection on ecf.Projects
    actions {
      /** Stops reading the work items of this project. What was read stays. */
      action disconnect() returns Projects;
      /**
       * Names the SAP system the work items of this project are about, so that agent steps
       * whose template allows it can look things up there (D44). Empty: none.
       */
      action nameSapSystem(system : String(40)) returns Projects;
    };

  /** How far the reading of each kind of work item of each project has come. */
  @readonly
  entity ReadingStatus as projection on ecf.ReadCursors;

  /** The names of the SAP systems this installation is connected to. */
  function sapSystems() returns many String;

  /** Settings an administrator changes while the installation runs. */
  @readonly
  entity Settings      as projection on ecf.Settings;

  /**
   * The kill switch (requirement AI-11): from now on no agent step starts. Steps that run finish.
   * A step that was refused fails, and a contributor retries it when agents are allowed again.
   */
  action stopAgents()  returns Boolean;

  /** Lifts the kill switch. */
  action allowAgents() returns Boolean;

  /** Connects a Cloud ALM project by its id. Its work items are read from then on. */
  action connectProject(projectId : String(36) not null) returns Projects;
}

/**
 * Work the system does by itself to follow Cloud ALM. Not reachable over HTTP.
 */
@protocol: 'none'
service ReadingTasks {
  /** The scheduled reading of all connected projects. */
  event readCloudAlm {}
}

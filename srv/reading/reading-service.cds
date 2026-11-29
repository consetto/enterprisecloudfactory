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
    };

  /** How far the reading of each kind of work item of each project has come. */
  @readonly
  entity ReadingStatus as projection on ecf.ReadCursors;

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

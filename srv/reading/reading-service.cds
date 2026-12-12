using {ecf} from '../../db/schema';

/**
 * What a system admin does to connect Cloud ALM: choose the projects ECF works in, and see how
 * the reading of their work items is doing.
 */
@requires: 'SystemAdmin'
service AdminService {

  @readonly
  entity Projects      as projection on ecf.Projects
    actions {
      /** Stops reading the work items of this project. What was read stays. */
      action disconnect() returns Projects;
      /**
       * Names an SAP system of this project: its development system, or with the role
       * `sandbox` its sandbox. Steps deploy to the system of their target, and agent steps
       * whose template allows it look things up in the development system, or in the sandbox
       * where no development system is named (D44). Empty: none.
       */
      action nameSapSystem(system : String(40), role : String(12)) returns Projects;
      /**
       * Connects the repository of the project at the git provider, by its name there, for
       * example `consetto/test-repo` (D28). ECF checks that it reaches the repository and says
       * how the branch pull requests go to is protected (GIT-13). Empty: none. That branch is
       * the default branch of the repository unless another one is named.
       */
      action connectRepository(repository : String(200), branch : String(200)) returns RepositoryConnection;
    };

  /** The accounts of the git provider that are mapped to a person of ECF (GOV-11). */
  @readonly
  entity GitAccounts   as projection on ecf.GitAccounts;

  /**
   * Maps an account of the git provider to a person of ECF, with the roles that person holds.
   * A review in a pull request counts as a decision only from a mapped account.
   */
  action mapGitAccount(accountId : String(40) not null, login : String(100) not null, person : String(255) not null, roles : many String not null) returns GitAccounts;

  /** Removes the mapping of an account. */
  action unmapGitAccount(accountId : String(40) not null) returns Boolean;

  /** How far the reading of each kind of work item of each project has come. */
  @readonly
  entity ReadingStatus as projection on ecf.ReadCursors;

  /** The names of the SAP systems this installation is connected to. */
  function sapSystems() returns many String;

  /**
   * What this installation is connected to, as JSON, for the page of the system admin: Cloud
   * ALM and whether ECF writes there, the git provider, the model, the SAP systems with what ECF
   * may do in each, the address people reach ECF at, and whether agents are stopped. No key and
   * no address of a system is in it.
   */
  function installation() returns LargeString;

  /** Settings a system admin changes while the installation runs. */
  @readonly
  entity Settings      as projection on ecf.Settings;

  /**
   * The kill switch (requirement AI-11): from now on no agent step starts. Steps that run finish.
   * A step that was refused fails, and whoever steers its run retries it when agents are allowed
   * again.
   */
  action stopAgents()  returns Boolean;

  /** Lifts the kill switch. */
  action allowAgents() returns Boolean;

  /** Connects a Cloud ALM project by its id. Its work items are read from then on. */
  action connectProject(projectId : String(36) not null) returns Projects;
}

/** What connecting a repository found. */
type RepositoryConnection {
  repository              : String(200);
  branch                  : String(200);
  private                 : Boolean;
  /** Whether the provider could say how the branch is protected. */
  protectionKnown         : Boolean;
  /** Why not, when it could not. */
  protectionNote          : String(500);
  pullRequestRequired     : Boolean;
  approvals               : Integer;
  dismissesStaleApprovals : Boolean;
  requiredChecks          : many String;
}

/**
 * Work the system does by itself to follow Cloud ALM. Not reachable over HTTP.
 */
@protocol: 'none'
service ReadingTasks {
  /** The scheduled reading of all connected projects. */
  event readCloudAlm {}
}

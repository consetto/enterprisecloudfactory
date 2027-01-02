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
      /**
       * Everybody ECF knows of for this project: the people of its team in Cloud ALM, and
       * those a system admin decided about (NFR-01, D30). A person reaches the project when
       * the team names them or it was granted, and not when it was refused.
       */
      function access()                                 returns many ProjectAccess;
      /** Lets a person reach this project who is not in its team: by email address or sign-in name. */
      action   grantAccess(person : String(255) not null)  returns many ProjectAccess;
      /** Keeps a person from this project, also when its team names them. */
      action   refuseAccess(person : String(255) not null) returns many ProjectAccess;
      /** Takes back what was granted or refused: the team of Cloud ALM decides again. */
      action   leaveAccessToTeam(person : String(255) not null) returns many ProjectAccess;
      /** Reads the team of this project from Cloud ALM now, instead of at the next hour. */
      action   readTeam()                               returns Projects;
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
   * ALM and whether ECF writes there, the git provider, the model and why its key cannot be used
   * now, the SAP systems with what ECF may do in each, the address people reach ECF at, and
   * whether agents are stopped. No key and no address of a system is in it.
   */
  function installation() returns LargeString;

  /** Settings a system admin changes while the installation runs. */
  @readonly
  entity Settings      as projection on ecf.Settings;

  /**
   * The kill switch (requirement AI-11): from now on no agent step starts, and the jobs
   * in which agents work in the pipeline are ended. A call of a model that is under way
   * finishes. A step that was refused, or whose job was ended, fails; when agents are allowed
   * again, ECF starts it again by itself, unless its run is paused.
   */
  action stopAgents()  returns Boolean;

  /** Lifts the kill switch. */
  action allowAgents() returns Boolean;

  /** Connects a Cloud ALM project by its id. Its work items are read from then on. */
  action connectProject(projectId : String(36) not null) returns Projects;

  /**
   * The projects Cloud ALM shows to ECF, by name, for the person who chooses one to connect,
   * each with whether it is connected already. Fails with a sentence when Cloud ALM cannot
   * be asked: the id of a project can still be typed then.
   */
  function cloudAlmProjects() returns many CloudAlmProject;

  /**
   * The repositories ECF can work with at the git provider, by name, for the person who
   * chooses the one of a project. `complete` says whether these are all.
   */
  function repositories() returns RepositoryChoice;

  /** The branches of a repository, by name, for the person who chooses where pull requests go. */
  function branches(repository : String(200) not null) returns BranchChoice;
}

/** A project of Cloud ALM that can be connected. */
type CloudAlmProject {
  id        : String(36);
  name      : String(255);
  /** Whether ECF reads its work items already. */
  connected : Boolean;
}

/** The repositories a person chooses from. */
type RepositoryChoice {
  repositories : many {
    name          : String(200);
    defaultBranch : String(200);
    private       : Boolean;
  };
  /** Whether these are all: a provider is not asked for more than some hundreds. */
  complete     : Boolean;
}

/** The branches a person chooses from. */
type BranchChoice {
  branches : many {
    name      : String(200);
    /** Whether the provider protects it in some way. */
    protected : Boolean;
  };
  complete : Boolean;
}

/** One person and one project: where the reach comes from, and whether it holds. */
type ProjectAccess {
  /** The email address, or the name of the sign-in, in lower case. Personal data. */
  person    : String(255);
  /** Whether Cloud ALM names the person in a team of the project. */
  team      : Boolean;
  /** `granted` or `refused` by a system admin, or nothing. */
  decided   : String(10);
  decidedBy : String(255);
  decidedAt : Timestamp;
  /** Whether the person reaches the project. */
  reaches   : Boolean;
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

  /** The complete comparison of all connected projects, at longer intervals (CALM-04). */
  event compareCloudAlm {}

  /** The scheduled reading of the teams of all connected projects (NFR-01). */
  event readTeams {}
}

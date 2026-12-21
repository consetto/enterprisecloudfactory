using {ecf} from '../../db/schema';

/**
 * What a process admin does with process templates: check one, put a version in use for a
 * project, take it out of use. Templates are written in their source, not here (D20).
 */
@requires: 'ProcessAdmin'
service TemplateService {

  /** The versions of templates that were activated at some time. They never change. */
  @readonly
  entity Revisions   as
    projection on ecf.TemplateRevisions {
      *
    }
    excluding {
      parsed
    };

  /**
   * The connected projects by name, to choose the one a template is put in use for. A process
   * admin manages the templates of the installation, so all of them are named here; what is in
   * a project is shown by the run service, to those who reach the project.
   */
  @readonly
  entity Projects    as
    select from ecf.Projects {
      key ID,
          name
    }
    where
      active = true;

  @readonly
  entity Activations as projection on ecf.TemplateActivations
    actions {
      /** Takes the template out of use. Runs that have started go on; no new run starts. */
      action deactivate() returns Activations;
    };

  type Problem {
    /** The line in the template file, where it could be determined. */
    line    : Integer;
    /** Where in the template, for example `stages/1/steps/0/role`. */
    path    : String;
    message : String;
  }

  type Check {
    template : String;
    /** Whether the template could be activated as it is. */
    valid    : Boolean;
    /** The version this content would be. */
    revision : String;
    problems : many Problem;
    /** What people who activate the template or look at its runs must be told. */
    notices  : many String;
  }

  /**
   * The names of the templates the source has. With a project: those of its repository, where
   * that holds templates under `.ecf/templates/`, otherwise those of the installation (D20).
   */
  function available(project : String(36))                        returns many String;

  /** Loads a template from its source and checks it, without activating anything. */
  action   check(template : String(60) not null,
                 project : String(36))                             returns Check;

  /**
   * Puts the template, as its source has it now, in use for the work items of its kind in a
   * project. A newer version replaces the active one for new runs. A template in which a pull
   * request decides is refused when the branch of the project's repository is not protected
   * (GIT-13); what ECF could not verify is noted on the activation.
   */
  action   activate(project : String(36) not null,
                    template : String(60) not null)                returns Activations;
}

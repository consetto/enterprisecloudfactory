import cds from '@sap/cds';
import { projectTemplates, repositoryFindings } from '../git/templates.ts';
import { gitProvider, templateSource } from '../ports.ts';
import { activateTemplate, checkTemplate, deactivateTemplate, TemplateError } from './templates.ts';

/** How many problems of a template an answer lists; a template with more has other worries. */
const MAX_PROBLEMS = 50;

export class TemplateService extends cds.ApplicationService {
  override init() {
    /**
     * Where the templates of a project come from: its repository when that holds templates,
     * otherwise the installation (D20).
     */
    const source = async (req: cds.Request, project?: string | null) => {
      if (project) {
        try {
          const own = await projectTemplates(gitProvider(), project);
          if (own) return own;
        } catch (error) {
          return req.reject(
            502,
            `The templates of the project's repository could not be read: ${(error as Error).message}`,
          );
        }
      }
      return templateSource() ?? req.reject(503, 'No source of process templates is configured.');
    };

    const refuse = (req: cds.Request, error: unknown) => {
      if (!(error instanceof TemplateError)) throw error;
      // The problems go into the answer one by one, each with its place in the file.
      const details = error.problems.slice(0, MAX_PROBLEMS).map((problem) => ({
        message:
          problem.line === undefined ? problem.message : `Line ${problem.line}: ${problem.message}`,
        target: problem.path.join('/'),
      }));
      return req.reject({
        status: error.status,
        message: error.message,
        ...(details.length > 0 ? { details } : {}),
      });
    };

    this.on('available', async (req) =>
      (await source(req, (req.data as { project?: string | null }).project)).list(),
    );

    this.on('check', async (req) => {
      const { template, project } = req.data as { template: string; project?: string | null };
      const checked = await checkTemplate(await source(req, project), template);
      if (!checked) return req.reject(404, `There is no template called "${template}".`);
      return {
        template,
        valid: checked.template !== undefined && checked.problems.length === 0,
        revision: checked.revision,
        problems: checked.problems.slice(0, MAX_PROBLEMS).map((problem) => ({
          line: problem.line ?? null,
          path: problem.path.join('/'),
          message: problem.message,
        })),
        notices: [...checked.notices],
      };
    });

    this.on('activate', async (req) => {
      const { project, template } = req.data as { project: string; template: string };
      try {
        const { activation } = await activateTemplate(
          await source(req, project),
          project,
          template,
          req.user.id,
          (loaded) => repositoryFindings(gitProvider(), project, loaded),
        );
        return cds.ql.SELECT.one.from('TemplateService.Activations').where({ ID: activation.ID });
      } catch (error) {
        return refuse(req, error);
      }
    });

    this.on('deactivate', 'Activations', async (req) => {
      try {
        const [{ ID }] = req.params as [{ ID: string }];
        await deactivateTemplate(ID, req.user.id);
        return cds.ql.SELECT.one.from('TemplateService.Activations').where({ ID });
      } catch (error) {
        return refuse(req, error);
      }
    });

    return super.init();
  }
}

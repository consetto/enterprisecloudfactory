/**
 * What the reason of a failed review says when every model declined it: what people can do
 * about it. Where the template allows it, that includes continuing the run without the AI
 * review, and the reason names the role that can.
 */
import { afterDeclined, continuedBy, continuesWithoutReview, type StepRequest } from '@ecf/core';
import cds from '@sap/cds';
import { templateOfRevision } from '../templates/templates.ts';

const LOG = cds.log('agents');

/**
 * The role whose holders can continue the run of a step without its AI review. Nothing where
 * the template does not allow it, and nothing where the template of the run cannot be read: the
 * reason then names no way that may not be there.
 */
export async function continuedByRole(request: StepRequest): Promise<string | undefined> {
  if (!continuesWithoutReview(request.step)) return undefined;
  try {
    return await cds.tx(async () => {
      const run = (await cds.ql.SELECT.one
        .from('ecf.Runs')
        .columns('revision_ID')
        .where({ ID: request.run.id })) as { revision_ID: string } | undefined;
      if (!run) return undefined;
      return continuedBy(await templateOfRevision(run.revision_ID), request.stage);
    });
  } catch (error) {
    LOG.warn('who can continue without the AI review could not be read', {
      run: request.run.id,
      reason: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * What people can do about the declined review of a step, in the words of `afterDeclined`.
 *
 * @param what What was to be reviewed: "the requirement", "the change", "the code of the feature".
 */
export async function declinedAdvice(request: StepRequest, what: string): Promise<string> {
  return afterDeclined(what, await continuedByRole(request));
}

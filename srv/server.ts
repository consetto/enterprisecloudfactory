/**
 * Start-up of the backend, on top of CAP's standard server.
 */
import cds from '@sap/cds';
import { deliveryHandler } from './git/deliveries.ts';
import { readinessHandler } from './readiness.ts';
import { fillListColumns } from './reading/reader.ts';
import { releaseStepsAtWork } from './runs/steps.ts';
import { searchEveryWord } from './search.ts';
import { install, schedule } from './start-up.ts';
import {
  isDevelopmentSignIn,
  refusedUnderDevelopmentSignIn,
  unsafeSignIn,
} from './start-up-checks.ts';
import { noteEarlierChecks } from './systems/outdated-checks.ts';
import { featureAddress, runAddress, serveUi } from './ui/static.ts';

const LOG = cds.log('ecf');

const refusal = unsafeSignIn(cds.env.requires.auth?.kind, process.env);
if (refusal !== undefined) throw new Error(refusal);

// Liveness is CAP's own /health. Readiness says more: the database answers and is deployed.
cds.on('bootstrap', (app) => {
  app.get('/ready', readinessHandler);
  // Where the git provider delivers its events. No sign-in: a delivery carries a signature.
  app.post('/webhooks/github', deliveryHandler);
  // Everything below signs a person in. With the test users of the configuration file that is
  // done only for requests from this machine (start-up-checks.ts).
  if (isDevelopmentSignIn(cds.env.requires.auth?.kind)) {
    app.use((req, res, next) => {
      // CAP's liveness check signs nobody in and tells nothing.
      if (req.path === '/health') return next();
      const why = refusedUnderDevelopmentSignIn(req.socket.remoteAddress, req.headers, process.env);
      if (why === undefined) return next();
      res.status(403).type('text/plain').send(why);
    });
  }
  // The permanent address of a run (VIS-18, UI-17), which ECF writes to work items and to pull
  // requests. It leads to the page of the run in the UI; with `path`, and `line`, to that place
  // in the change of the run.
  app.get('/runs/:id', (req, res) => {
    const id = String(req.params.id);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      res.sendStatus(404);
      return;
    }
    res.redirect(302, runAddress(id, req.query.path, req.query.line));
  });
  // The permanent address of the page of a feature, which ECF writes to the feature in Cloud
  // ALM where it has something to say of it that no run says (COD-18). What follows the
  // question mark tells such links apart and is not read.
  app.get('/features/:id', (req, res) => {
    const id = String(req.params.id);
    if (!/^[0-9a-z-]{1,36}$/i.test(id)) {
      res.sendStatus(404);
      return;
    }
    res.redirect(302, featureAddress(id));
  });
  serveUi(app);
});

// What the work needs is in place before any of it is scheduled (start-up.ts).
cds.once('served', async () => {
  searchEveryWord();
  install();
  await schedule();
});

cds.once('served', async () => {
  // States stored before the lists of the UI had their columns get them now.
  try {
    const filled = await fillListColumns();
    if (filled > 0) LOG.info('filled the list columns of stored work items', { filled });
  } catch (error) {
    LOG.warn('the list columns of stored work items could not be filled', error);
  }
  // Checks of tested features made before ECF kept which requests a check covers get that now,
  // so that a deployment into one of their requests makes them outdated as well (COD-18).
  try {
    const noted = await noteEarlierChecks();
    if (noted > 0) LOG.info('noted the checks of tested features made earlier', { noted });
  } catch (error) {
    LOG.warn('the checks of tested features made earlier could not be noted', error);
  }
});

// An instance that is stopped, as at every deployment, lets go of the steps it carries out, so
// that another instance starts them again at the next sweep. CAP waits for this, and then gives
// the process about a second.
cds.once('shutdown', async () => {
  try {
    await releaseStepsAtWork();
  } catch (error) {
    LOG.warn('the steps at work could not be let go', { reason: (error as Error).message });
  }
});

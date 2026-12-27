/**
 * The UI as files (architecture, sections 5.1 and 7.16). On BTP the application router serves
 * them. Where the built UI lies beside the backend, as on a developer's machine or in one
 * container, the backend serves it itself, under the content security policy the application
 * router is to set, so that the UI is built and tested under that policy (spike SP-5).
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';
import express, { type Application, type NextFunction, type Request, type Response } from 'express';

/** Where the UI is reached, in front of the backend. */
export const UI_PATH = '/ui';
const UI5 = 'https://ui5.sap.com';

/**
 * The policy of the UI. UI5 comes from SAP's delivery network; everything else, also the worker
 * of the diff editor, from the UI's own origin. The editor needs inline styles; nothing needs
 * `unsafe-eval`, and nothing is loaded from `blob:` or `data:` addresses but fonts and images.
 */
export const UI_POLICY = [
  "default-src 'self'",
  `script-src 'self' ${UI5}`,
  `style-src 'self' ${UI5} 'unsafe-inline'`,
  `font-src 'self' ${UI5} data:`,
  `img-src 'self' ${UI5} data:`,
  `connect-src 'self' ${UI5}`,
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** The address of a run in the UI, or of a place in its change. */
export function runAddress(id: string, path?: unknown, line?: unknown): string {
  const page = `${UI_PATH}/index.html#/Runs(${id})`;
  if (typeof path !== 'string' || path === '') return page;
  const query = new URLSearchParams({ path });
  if (typeof line === 'string' && /^[1-9]\d{0,6}$/.test(line)) query.set('line', line);
  return `${page}/change?${query.toString()}`;
}

/** The address of the page of a feature in the UI. */
export function featureAddress(id: string): string {
  return `${UI_PATH}/index.html#/Features('${encodeURIComponent(id)}')`;
}

/** Serves the built UI under `/ui`, when it is there. */
export function serveUi(app: Application): void {
  const configured = (cds.env as { ecf?: { ui?: { folder?: string } } }).ecf?.ui?.folder;
  const folder =
    configured ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'app', 'ecf', 'dist');
  if (!existsSync(join(folder, 'index.html'))) return;
  app.use(
    UI_PATH,
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('content-security-policy', UI_POLICY);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'same-origin');
      next();
    },
    express.static(folder, { index: 'index.html', maxAge: 0 }),
  );
  cds.log('ui').info('the UI is served', { path: UI_PATH, folder });
}

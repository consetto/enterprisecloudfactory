import cds from '@sap/cds';
import { afterEach, describe, expect, it } from 'vitest';
import { lintInThread, lintLoad, lintThreads } from '../../srv/checks/lint.ts';

const FILES = new Map([
  [
    'src/zcl_a.clas.abap',
    'CLASS zcl_a DEFINITION PUBLIC.\nENDCLASS.\nCLASS zcl_a IMPLEMENTATION.\nENDCLASS.\n',
  ],
]);
const settings = cds.env as { ecf?: { checks?: { lintThreads?: number } } };

afterEach(() => {
  delete settings.ecf?.checks;
});

describe('the threads abaplint runs on', () => {
  it('are two at a time unless the installation says otherwise', () => {
    expect(lintThreads()).toBe(2);
    settings.ecf = { ...settings.ecf, checks: { lintThreads: 5 } };
    expect(lintThreads()).toBe(5);
    settings.ecf = { ...settings.ecf, checks: { lintThreads: 0 } };
    expect(lintThreads()).toBe(2);
  });

  it('are not more than the limit: a check that finds them at work waits for one, and all run', async () => {
    settings.ecf = { ...settings.ecf, checks: { lintThreads: 1 } };
    const all = [lintInThread(FILES, null), lintInThread(FILES, null), lintInThread(FILES, null)];
    // Started together: one lints, two wait.
    await new Promise((resolve) => setImmediate(resolve));
    expect(lintLoad()).toEqual({ busy: 1, waiting: 2 });
    const results = await Promise.all(all);
    expect(results.map((result) => result.ran)).toEqual([true, true, true]);
    expect(lintLoad()).toEqual({ busy: 0, waiting: 0 });
  }, 120_000);

  it('gives the thread back when the thread ends in good order without a result', async () => {
    settings.ecf = { ...settings.ecf, checks: { lintThreads: 1 } };
    // A program that ends at once and says nothing.
    const silent = await lintInThread(FILES, null, 60_000, new URL('data:text/javascript,'));
    expect(silent).toMatchObject({ ran: false, reason: 'abaplint ended without a result.' });
    expect(lintLoad()).toEqual({ busy: 0, waiting: 0 });
    expect((await lintInThread(FILES, null)).ran).toBe(true);
  }, 120_000);

  it('gives the thread back when abaplint did not finish in its time', async () => {
    settings.ecf = { ...settings.ecf, checks: { lintThreads: 1 } };
    const late = await lintInThread(FILES, null, 1);
    expect(late.ran).toBe(false);
    expect(lintLoad()).toEqual({ busy: 0, waiting: 0 });
    expect((await lintInThread(FILES, null)).ran).toBe(true);
  }, 120_000);
});

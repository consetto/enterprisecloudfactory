import { readFileSync } from 'node:fs';
import type { WorkItem } from '@ecf/core';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { forgetOpenPullRequests } from '../../srv/git/pull-requests.ts';
import {
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { readAllProjects } from '../../srv/reading/reader.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import {
  beginFeatureCheck,
  endFeatureCheck,
  outdateChecks,
} from '../../srv/systems/outdated-checks.ts';
import { NO_PULL_REQUEST } from '../../srv/systems/system-check.ts';
import { FakeWorkItems } from '../integration/fake-work-items.ts';
import { commitOf, MemoryGit, REPOSITORY } from '../integration/memory-git.ts';
import { MemoryTemplates, StandIn, until } from '../integration/stand-ins.ts';
import { as, backend } from '../integration/support.ts';

/**
 * The UI in a real browser, against the backend with stand-ins for Cloud ALM, the git provider
 * and the agents: what a person sees and can do, and that the content security policy refuses
 * nothing the UI needs.
 */
const CLASS = 'src/zcl_tax.clas.abap';
const BEFORE = 'CLASS zcl_tax DEFINITION PUBLIC.\nENDCLASS.\n';
const AFTER = 'CLASS zcl_tax DEFINITION PUBLIC.\n  PUBLIC SECTION.\n    METHODS net.\nENDCLASS.\n';
/** A Markdown file as a pull request can bring it: structure, and what must not act in a page. */
const DESIGN = 'docs/design/net.md';
const DESIGN_TEXT = [
  '# Design of the net amount',
  '',
  'The method **net** returns the amount without tax.',
  '',
  '| Field | Type |',
  '| --- | --- |',
  '| net | amount |',
  '',
  '[To the web](https://www.sap.com) and [inside](docs/other.md) and [bad](javascript:window.ecfAttacked=1)',
  '',
  'A picture: ![a picture](https://example.com/x.png)',
  '',
  '<script>window.ecfAttacked = 2</script>',
  '',
  '<img src="https://example.com/y.png" onerror="window.ecfAttacked = 3">',
  '',
].join('\n');
const TEMPLATE = `schema: ecf/template/v1
id: views
name: Views
limits: { cost: 9.00 }
start:
  workItem: requirement
  when: { field: tags, becomes: ecf-views }
stages:
  - id: review
    maxRounds: 3
    steps:
      - id: look
        type: agent
        mode: review
        runs: backend
        role: roles/reviewer.md
        result: code-review
        limits: { time: 10m, cost: 1.00 }
    gate:
      onReject: { returnTo: review, after: commit }
  - id: approval
    gate:
      approval: { channel: pull-request, by: Reviewer }
`;

/** A template for a feature, as its check is: started for a feature, without an approval. */
const FEATURE_TEMPLATE = `schema: ecf/template/v1
id: feature-views
name: Check of a feature
limits: { cost: 9.00 }
start:
  workItem: feature
  when: { field: status, becomes: SUCCESSFULLY_TESTED }
stages:
  - id: check
    steps:
      - id: look
        type: agent
        mode: review
        runs: backend
        role: roles/reviewer.md
        result: code-review
        limits: { time: 10m, cost: 1.00 }
`;

const port = new FakeWorkItems();
const git = new MemoryGit({ [CLASS]: BEFORE });
const templates = new MemoryTemplates();
const reviewer = new StandIn();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(git);
const { test, sql } = backend();
const { POST, GET } = test;
const RUNS = '/odata/v4/run';

interface Run {
  ID: string;
  status: string;
}
let counter = 0;
async function run(title: string, checks: 'passed' | 'fail'): Promise<Run> {
  counter += 1;
  const projectId = `00000000-0000-0000-0014-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST('/odata/v4/admin/connectProject', { projectId }, as('system-admin'));
  await POST(
    `/odata/v4/admin/Projects('${projectId}')/connectRepository`,
    { repository: REPOSITORY },
    as('system-admin'),
  );
  templates.put('views', TEMPLATE, { 'roles/reviewer.md': 'You review.' });
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(counter).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `14-${counter}`,
    changedAt: `2026-12-09T10:00:0${counter}.000000Z`,
    fields: { title, status: 'CIPREQUINP', tags: [] },
  };
  port.put(item);
  await readAllProjects(port);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: 'views' },
    as('process-admin'),
  );
  port.put({
    ...item,
    fields: { ...item.fields, tags: ['ecf-views'] },
    changedAt: `2026-12-09T11:00:0${counter}.000000Z`,
  });
  reviewer.answers.set('look', async (request) => {
    const linked = await sql(
      `SELECT 1 FROM ecf_RunPullRequests WHERE run_ID = '${request.run.id}'`,
    );
    if (linked.rows.length === 0) return { outcome: 'failed', reason: NO_PULL_REQUEST };
    if (checks === 'fail') return { outcome: 'failed', reason: 'The model did not answer.' };
    const content = JSON.stringify({
      commit: commitOf(1),
      outcome: 'passed',
      review: {
        findings: [
          {
            severity: 'warning',
            topic: 'correctness',
            path: CLASS,
            line: 3,
            title: 'No range check',
            detail: 'NET accepts every rate.',
            suggestion: null,
          },
        ],
      },
    }).replaceAll("'", "''");
    await sql(
      `INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt) VALUES (gen_random_uuid(), '${request.run.id}', 'review', ${request.round}, 'look', 'code-review', '${content}', 'x', true, now())`,
    );
    return { outcome: 'succeeded', checks: 'passed' };
  });
  await readAllProjects(port);
  await handleTransitions(port);
  const found = (status: string) =>
    until(async () => {
      const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
      const [row] = data.value as Run[];
      return row?.status === status && row;
    }, `a run of ${item.displayId} that is ${status}`);
  const waiting = await found('failed');
  git.push(500 + counter, commitOf(1), { [CLASS]: AFTER, [DESIGN]: DESIGN_TEXT });
  await POST(
    `${RUNS}/Runs(${waiting.ID})/attachPullRequest`,
    { number: 500 + counter },
    as('developer'),
  );
  const reached = await found(checks === 'passed' ? 'awaiting-decision' : 'failed');
  if (checks === 'fail') {
    await until(async () => {
      const failed = await sql(
        `SELECT 1 FROM ecf_StepExecutions WHERE run_ID = '${reached.ID}' AND state = 'failed'`,
      );
      return failed.rows.length === 2;
    }, 'the second failure of the step');
  }
  return reached;
}

let browser: Browser;
let base: string;
let approval: Run;
let repair: Run;
const refused: string[] = [];

/** A window of the browser in which a test user is signed in. */
async function signedIn(user: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    httpCredentials: { username: user, password: '' },
    viewport: { width: 1500, height: 900 },
  });
  const page = await context.newPage();
  page.on('console', (message) => {
    if (/Refused to|Content Security Policy/i.test(message.text())) refused.push(message.text());
  });
  return { context, page };
}

beforeAll(async () => {
  git.revisions = new Map([['b'.repeat(40), { [CLASS]: BEFORE }]]);
  setStepExecutor('agent:backend', reviewer);
  // Braces in a title: text from Cloud ALM, which every page must show as text.
  approval = await run('Net amount of an invoice {net}', 'passed');
  repair = await run('Tax of an order', 'fail');
  base = (test as unknown as { url: string }).url;
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

afterAll(async () => {
  await browser?.close();
});

describe('the UI of ECF in a browser', () => {
  it('starts with a tile per area, and shows each person the runs that wait for them', async () => {
    const asReviewer = await signedIn('reviewer');
    await asReviewer.page.goto(`${base}/ui/`);
    // The home page: what waits for me, and what waits at all.
    const work = asReviewer.page.locator('.ecfTile').filter({ hasText: 'My work' });
    await work.getByText('2 waiting in all').waitFor();
    expect(await work.locator('.sapMNCValue').textContent()).toBe('1');
    // The welcome says the same in a sentence, and a screen reader hears what the tile shows.
    await asReviewer.page.getByText('One run waits for you. One run has failed.').waitFor();
    const heard = (await work.getAttribute('aria-label')) ?? '';
    expect(heard.split('\n').slice(0, 3)).toEqual(['My work', 'Waiting for me', '1']);
    expect(heard).toContain('2 waiting in all');
    await asReviewer.page
      .locator('.ecfTile')
      .filter({ hasText: 'Runs' })
      .getByText('1 failed')
      .waitFor();
    await work.click();
    await asReviewer.page.getByText('For me (1)').waitFor();
    await asReviewer.page.getByText('Net amount of an invoice').first().waitFor();
    expect(await asReviewer.page.getByText('Tax of an order').count()).toBe(0);
    await asReviewer.page.getByText('All waiting (2)').click();
    await asReviewer.page.getByText('Tax of an order').first().waitFor();
    // Who is signed in, in the menu of the person.
    await asReviewer.page.locator('.ecfUser').click();
    await asReviewer.page.getByText('reviewer', { exact: true }).waitFor();
    await asReviewer.page.getByText('Reviewer', { exact: true }).waitFor();
    await asReviewer.context.close();

    const developer = await signedIn('developer');
    await developer.page.goto(`${base}/ui/#/Work`);
    await developer.page.getByText('For me (1)').waitFor();
    await developer.page.getByText('Tax of an order').filter({ visible: true }).first().waitFor();
    await developer.page
      .getByText('Repair the failed step')
      .filter({ visible: true })
      .first()
      .waitFor();
    await developer.context.close();

    // Both runs are in git from their first stage: nothing waits for a requirement engineer,
    // whose role the menu names as people read it.
    const engineer = await signedIn('requirement-engineer');
    await engineer.page.goto(`${base}/ui/#/Work`);
    await engineer.page.getByText('For me (0)').waitFor();
    await engineer.page.locator('.ecfUser').click();
    await engineer.page.getByText('Requirement Engineer', { exact: true }).waitFor();
    await engineer.context.close();
  });

  it('keeps the theme a person chooses, and scopes every page to the project chosen', async () => {
    const { context, page } = await signedIn('auditor');
    await page.goto(`${base}/ui/`);
    const work = page.locator('.ecfTile').filter({ hasText: 'My work' });
    await work.getByText('2 waiting in all').waitFor();
    await page.locator('html.sapUiTheme-sap_horizon').waitFor();

    // The settings are in the menu of the person. A choice shows at once and is kept on "Save".
    await page.locator('.ecfUser').click();
    await page.getByText('Settings', { exact: true }).click();
    await page.getByText('High contrast black', { exact: true }).click();
    await page.locator('html.sapUiTheme-sap_horizon_hcb').waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('html.sapUiTheme-sap_horizon').waitFor();
    await page.locator('.ecfUser').click();
    await page.getByText('Settings', { exact: true }).click();
    await page.getByText('Dark', { exact: true }).click();
    await page.getByRole('button', { name: 'Save' }).click();
    await page.locator('html.sapUiTheme-sap_horizon_dark').waitFor();
    await until(
      async () => (await GET(`${RUNS}/me()`, as('auditor'))).data.theme === 'dark',
      'the theme to be kept',
    );

    // The project: the numbers of the tiles and the lists follow it.
    await page.locator('.ecfProject').click();
    await page.getByRole('option', { name: 'Project 1', exact: true }).click();
    await work.getByText('1 waiting in all').waitFor();
    await work.click();
    await page.getByText('All waiting (1)').click();
    await page.getByText('Net amount of an invoice').first().waitFor();
    expect(await page.getByText('Tax of an order').count()).toBe(0);

    // Both are kept in ECF: the page starts with them the next time, in any browser.
    await context.close();
    const again = await signedIn('auditor');
    await again.page.goto(`${base}/ui/`);
    await again.page.locator('html.sapUiTheme-sap_horizon_dark').waitFor();
    await again.page
      .locator('.ecfTile')
      .filter({ hasText: 'My work' })
      .getByText('1 waiting in all')
      .waitFor();
    await again.context.close();
  });

  it('lists the requirements and shows one in plain words: where it stands, what the review found', async () => {
    const item = (await GET(`${RUNS}/Runs(${approval.ID})?$select=workItem`, as('viewer'))).data
      .workItem as string;
    port.details.set(item, { description: 'As a clerk I want the net amount of an invoice.' });
    const review = JSON.stringify({
      verdict: 'needs-clarification',
      summary: 'The rounding rule is missing.',
      approach: {
        kind: 'development',
        reasons: 'No standard function rounds this way.',
        toConfirm: [],
      },
      feasibility: { cleanCoreLevel: 'A', effort: 'small', affected: [], risks: [] },
      findings: [
        {
          severity: 'high',
          topic: 'clarity',
          title: 'No rounding rule',
          detail: 'Say how to round.',
        },
      ],
      questions: ['How is the amount rounded?'],
      assumptions: [],
    });
    await sql(
      `INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt) VALUES (gen_random_uuid(), '${approval.ID}', 'review', 1, 'look', 'requirement-review', '${review}', 'x', true, now())`,
    );

    const { context, page } = await signedIn('reviewer');
    await page.goto(`${base}/ui/`);
    const tile = page.locator('.ecfTile').filter({ hasText: 'Requirements' });
    await tile.getByText('2 in all').waitFor();
    await tile.click();
    await page.getByText('With ECF activity (2)').waitFor();
    await page.getByText('Waits for approval').first().waitFor();
    await page.getByText('Net amount of an invoice').first().click();

    // What Cloud ALM says, and where the requirement stands.
    await page.getByText('As a clerk I want the net amount of an invoice.').waitFor();
    await page.getByText(/^Read from Cloud ALM on /).waitFor();
    await page.getByText('This waits for you.').waitFor();
    await page.getByText('Waits for approval: Reviewer is asked to "Approve and merge"').waitFor();
    // The review, in words for people who are not technical.
    await page.getByText('Open points should be clarified first').waitFor();
    await page.getByText('How is the amount rounded?').waitFor();
    await page.getByText('No rounding rule').waitFor();
    await page.getByText('Own development is needed').waitFor();
    // From here to the run, for the details.
    await page.getByRole('button', { name: 'Show the details' }).click();
    await page.getByText('Net amount of an invoice').filter({ visible: true }).first().waitFor();
    await page.waitForURL(new RegExp(`Runs\\(${approval.ID}\\)`));
    await context.close();
  });

  it('shows a feature with its requirement, its code and versions, and lists the pull requests', async () => {
    const row = (
      await GET(`${RUNS}/Runs(${approval.ID})?$select=workItem,project_ID`, as('viewer'))
    ).data as { workItem: string; project_ID: string };
    const feature = `${row.workItem.slice(0, 20)}ffff${row.workItem.slice(24)}`;
    port.put({
      kind: 'feature',
      id: feature,
      projectId: row.project_ID,
      type: 'CALMFEAT',
      displayId: '6-1',
      changedAt: '2026-12-09T12:00:02.000000Z',
      fields: { title: 'Net amounts', status: 'IN_REALIZATION', priority: 30, tags: [] },
    });
    await readAllProjects(port);
    await sql(
      `INSERT INTO ecf_RunFeatures (run_ID, feature, displayId, title, origin, setAt, setBy) VALUES ('${approval.ID}', '${feature}', '6-1', 'Net amounts', 'taken', now(), 'test')`,
    );
    git.histories.set(CLASS, [
      {
        commit: 'b'.repeat(40),
        message: 'Add the class',
        author: 'ada',
        at: '2026-12-01T09:00:00Z',
      },
    ]);
    // The feature was set to "Successfully Tested" once, and ECF checked its transport requests.
    const checked = {
      system: 'DEV',
      feature,
      transports: [
        {
          id: 'DEVK900001',
          origin: 'assigned',
          found: true,
          description: 'Orders',
          owner: 'ADA',
          released: true,
        },
        {
          id: 'DEVK900009',
          origin: 'ecf',
          found: true,
          description: null,
          owner: 'ECF',
          released: false,
        },
      ],
      objects: [{ object: 'CLAS ZCL_TAX', transports: ['DEVK900001'], state: 'checked' }],
      notChecked: ['TABU ZTAX_RATES (DEVK900001): ECF reads no objects of the type TABU.'],
      checks: [{ check: 'atc', object: 'CLAS ZCL_TAX', status: 'failed' }],
      findings: [
        {
          severity: 'error',
          check: 'atc',
          object: 'CLAS ZCL_TAX',
          path: null,
          line: null,
          message: 'Use of an API that is {not} released.',
        },
      ],
      outcome: 'blocked',
      blocking: ['error'],
      notes: [],
    };
    await sql(
      `WITH run AS (
         INSERT INTO ecf_Runs (ID, project_ID, kind, workItem, displayId, template, revision_ID, status, stage, round, state, startedBy, startedAt, endedAt, endReason)
         SELECT gen_random_uuid(), '${row.project_ID}', 'feature', '${feature}', '6-1', 'feature-check', revision_ID, 'stopped', 'check', 1, '{}', 'ecf', now(), now(), 'rejected'
         FROM ecf_Runs WHERE ID = '${approval.ID}' RETURNING ID)
       INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt)
       SELECT gen_random_uuid(), ID, 'check', 1, 'transports', 'transport-check', '${JSON.stringify(checked).replaceAll("'", "''")}', 'x', false, now() FROM run`,
    );
    // And an AI agent reviewed the code against the requirement of the feature.
    const reviewed = {
      review: {
        verdict: 'changes-needed',
        summary: 'The tax rate is fixed in the code.',
        criteria: [
          {
            criterion: 'The rate comes from the table',
            state: 'not-met',
            evidence: 'Line 12 sets 19.',
          },
        ],
        findings: [
          {
            severity: 'error',
            topic: 'acceptance-criteria',
            path: 'zcl_tax.clas.abap',
            line: 12,
            title: 'The rate is a constant',
            detail: 'The requirement asks for the rate of the table.',
            suggestion: null,
          },
        ],
        notReviewed: [],
        assumptions: [],
      },
      outcome: 'blocked',
      blocking: ['error'],
      system: 'DEV',
      requirements: [{ id: row.workItem, displayId: '13-1', title: 'Net amount of an invoice' }],
      designs: [],
      files: [{ path: 'zcl_tax.clas.abap', object: 'CLAS ZCL_TAX', lines: 40 }],
      notRead: [],
      notGiven: ['of requirement 13-1: a picture, which ECF does not give to the agent'],
    };
    await sql(
      `INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt)
       SELECT gen_random_uuid(), ID, 'check', 1, 'review', 'transport-review', '${JSON.stringify(reviewed).replaceAll("'", "''")}', 'x', true, now()
       FROM ecf_Runs WHERE kind = 'feature' AND workItem = '${feature}'`,
    );
    // And ECF compared the objects with git, and opened a pull request with what the system holds.
    const inGit = {
      system: 'DEV',
      feature,
      repository: 'example/orders',
      branch: 'main',
      commit: 'b'.repeat(40),
      notInGit: 'pull-request',
      objects: [{ object: 'CLAS ZCL_TAX', state: 'differs', parts: ['main'], written: true }],
      pullRequest: {
        number: 512,
        url: 'https://git.example.com/example/orders/pull/512',
        branch: 'ecf/check-13-1',
        commit: 'c'.repeat(40),
      },
      findings: [
        {
          severity: 'info',
          check: 'git',
          object: 'CLAS ZCL_TAX',
          path: null,
          line: null,
          message: 'CLAS ZCL_TAX is in DEV in another version than on the branch main.',
        },
      ],
      outcome: 'passed',
      blocking: ['error'],
      notes: [],
    };
    await sql(
      `INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt)
       SELECT gen_random_uuid(), ID, 'check', 1, 'git', 'transport-git', '${JSON.stringify(inGit).replaceAll("'", "''")}', 'x', false, now()
       FROM ecf_Runs WHERE kind = 'feature' AND workItem = '${feature}'`,
    );

    const { context, page } = await signedIn('viewer');
    await page.goto(`${base}/ui/`);
    const tile = page.locator('.ecfTile').filter({ hasText: 'Features' });
    await tile.getByText('1 in all').waitFor();
    // With the keyboard, as a link is followed.
    await tile.focus();
    await page.keyboard.press('Enter');
    await page.getByText('With ECF activity (1)').waitFor();
    await page.getByText('Net amounts').first().click();

    // The feature, the requirement it is for, and its code as the main branch holds it.
    await page.getByText(/^Code in /).waitFor();
    // The check of its transport requests: how it went, the requests, the finding, what was left out.
    await page.getByText('Check when tested').waitFor();
    // The heading is the result of the whole check, with the step that decided it; the checks
    // of the system have a line of their own.
    await page.getByText('Failed: the checks of the system', { exact: true }).waitFor();
    await page
      .getByText(
        'Blocked: 1 object(s) of 2 transport request(s) checked in DEV, 1 error(s), 1 entr(ies) not checked',
      )
      .waitFor();
    const request = (id: string) => page.locator('li').filter({ hasText: id });
    await request('DEVK900001').getByText('released', { exact: true }).waitFor();
    await request('DEVK900001').getByText('assigned in Cloud ALM · owner ADA').waitFor();
    await request('DEVK900009')
      .getByText('known to ECF, not named by the feature · owner ECF')
      .waitFor();
    // A text of the system with braces is shown as it is.
    await page.getByText('Use of an API that is {not} released.').waitFor();
    await page
      .getByText('TABU ZTAX_RATES (DEVK900001): ECF reads no objects of the type TABU.')
      .waitFor();
    // The review of the code against the requirement: how it went, a criterion, and its
    // finding at the line.
    await page.getByText('AI review against the specification').waitFor();
    await page.getByText('The tax rate is fixed in the code.').waitFor();
    await page.getByText('The rate comes from the table: Line 12 sets 19.').waitFor();
    // What of the specification the review did without, under its own heading.
    await page.getByText('What the review was not given').waitFor();
    await page
      .getByText('of requirement 13-1: a picture, which ECF does not give to the agent')
      .waitFor();
    await page.getByText('Not met', { exact: true }).waitFor();
    await page.getByText('zcl_tax.clas.abap, line 12').waitFor();
    // The comparison with git, with the pull request ECF opened.
    await page.getByText('Comparison with git').waitFor();
    await page
      .getByText(
        'Passed: 1 object(s) compared with the branch main, 1 not as git has them, pull request #512',
      )
      .waitFor();
    const pull = page.getByRole('link', {
      name: 'Pull request #512 with the version of the system',
    });
    expect(await pull.getAttribute('href')).toBe('https://git.example.com/example/orders/pull/512');
    await page
      .getByText('CLAS ZCL_TAX is in DEV in another version than on the branch main.')
      .waitFor();
    await page.getByText('In Implementation').filter({ visible: true }).first().waitFor();
    await page.getByText('Net amount of an invoice').filter({ visible: true }).first().waitFor();
    await page.getByText('zcl_tax.clas.abap').first().waitFor();
    await page.getByText('not merged yet').first().waitFor();
    await page.locator('.monaco-diff-editor').waitFor();
    await page.getByText('zcl_tax DEFINITION PUBLIC', { exact: false }).first().waitFor();
    // Compared with the version of the pull request that is open: the line it adds shows.
    await page.locator('[id$="shownVersion"]').click();
    await page
      .locator('[id*="shownVersion"][role="option"]')
      .filter({ hasText: 'not merged yet' })
      .click();
    await page.locator('[id$="otherVersion"]').click();
    await page
      .locator('[id*="otherVersion"][role="option"]')
      .filter({ hasText: 'Add the class' })
      .click();
    await page.locator('.monaco-diff-editor .line-insert').first().waitFor();

    // A Markdown file is shown as a page: its structure, and nothing of it that would act.
    await page.getByText('net.md').first().click();
    const formatted = page.locator('.ecfMarkdown');
    // The file is new in the pull request that is open: the branch does not hold it yet.
    const version = async (which: 'shownVersion' | 'otherVersion', text: string) => {
      await page.locator(`[id$="${which}"]`).click();
      await page.locator(`[id*="${which}"][role="option"]`).filter({ hasText: text }).click();
    };
    await version('shownVersion', 'not merged yet');
    await formatted.locator('h1').getByText('Design of the net amount').waitFor();
    await formatted.locator('td').getByText('amount', { exact: true }).waitFor();
    await formatted.locator('strong').getByText('net', { exact: true }).waitFor();
    expect(await formatted.locator('script, img, style, iframe').count()).toBe(0);
    // A picture is its description, and HTML written into the file is the text it is.
    await formatted.getByText('A picture: [a picture]').waitFor();
    await formatted.getByText('<script>window.ecfAttacked = 2</script>').waitFor();
    await formatted.getByText('onerror="window.ecfAttacked = 3"', { exact: false }).waitFor();
    expect(await page.evaluate('window.ecfAttacked')).toBeUndefined();
    const web = formatted.getByText('To the web');
    expect(await web.getAttribute('href')).toBe('https://www.sap.com');
    expect(await web.getAttribute('target')).toBe('_blank');
    expect(await web.getAttribute('rel')).toBe('noopener noreferrer');
    // A link into the repository or to a script is text: it would be read as an address of ECF.
    expect(await formatted.getByText('inside', { exact: true }).getAttribute('href')).toBeNull();
    expect(await formatted.getByText('bad', { exact: true }).getAttribute('href')).toBeNull();
    // Switched to its source, and back; the choice is the person's.
    await page.locator('[id$="viewMode"]').getByText('Source').click();
    await page.getByText('# Design of the net amount', { exact: false }).first().waitFor();
    expect(await formatted.isHidden()).toBe(true);
    // Compared with another version it is the source, whatever was chosen.
    await page.locator('[id$="viewMode"]').getByText('Formatted').click();
    await formatted.locator('h1').waitFor();
    await version('otherVersion', 'not merged yet');
    await page.locator('.monaco-diff-editor').filter({ visible: true }).waitFor();
    expect(await formatted.isHidden()).toBe(true);

    // From the feature to its requirement, and back.
    await page.getByRole('link', { name: '14-1', exact: true }).click();
    await page.getByText('Where it stands').waitFor();
    await page.getByRole('link', { name: '6-1', exact: true }).click();
    await page
      .getByText(/^Code in /)
      .filter({ visible: true })
      .waitFor();

    // The pull requests of the runs, open ones with what is asked.
    await page.locator('.ecfEntries').getByText('Pull requests', { exact: true }).click();
    await page.getByText('Open (2)').waitFor();
    // A list is headed by what it lists, not by the name of the application once more.
    const heading = page.locator('[id$="fe::DynamicPageTitle"]').filter({ visible: true });
    await heading.getByText('Pull requests', { exact: true }).waitFor();
    expect(await heading.getByText('Enterprise Cloud Factory').count()).toBe(0);
    await page.getByText('Approve and merge').filter({ visible: true }).first().waitFor();
    await context.close();
  });

  it('offers who approves next to continue without an AI review every model declined, and asks for a note', async () => {
    // The review of the run failed because the model did not answer: nothing is offered.
    const before = await signedIn('reviewer');
    await before.page.goto(`${base}/runs/${repair.ID}`);
    await before.page.getByText('The model did not answer.').first().waitFor();
    expect(
      await before.page.getByRole('button', { name: 'Continue without the AI review' }).count(),
    ).toBe(0);
    await before.context.close();

    // Now its last call of the agent is one every model declined.
    const [failed] = (
      await sql(
        `SELECT stage, round, step, attempt FROM ecf_StepExecutions
          WHERE run_ID = '${repair.ID}' AND state = 'failed' ORDER BY attempt DESC LIMIT 1`,
      )
    ).rows as { stage: string; round: number; step: string; attempt: number }[];
    if (!failed) throw new Error('the run has no failed step');
    await sql(
      `INSERT INTO ecf_AgentInvocations (ID, run_ID, stage, round, step, attempt, product, model, endpoint, instructionsHash, inputsHash, inputs, outcome, costLimit, startedAt, endedAt)
       VALUES ('0d0d0d0d-0000-4000-8000-00000000d0d0', '${repair.ID}', '${failed.stage}', ${failed.round}, '${failed.step}', ${failed.attempt}, 'Claude', 'model', 'https://example.com', 'x', 'x', '[]', 'declined', 1, now(), now())`,
    );
    try {
      // Not to who steers the run: to who approves the pull request at the next gate.
      const developer = await signedIn('developer');
      await developer.page.goto(`${base}/runs/${repair.ID}`);
      await developer.page.getByRole('button', { name: 'Run the step again' }).waitFor();
      expect(
        await developer.page
          .getByRole('button', { name: 'Continue without the AI review' })
          .count(),
      ).toBe(0);
      await developer.context.close();

      const { context, page } = await signedIn('reviewer');
      await page.goto(`${base}/runs/${repair.ID}`);
      await page.getByRole('button', { name: 'Continue without the AI review' }).click();
      // The standard dialog of the action, with one field for the note.
      const dialog = page.getByRole('dialog');
      await dialog
        .getByText('What you reviewed and what you found (shown in place of the AI review)')
        .first()
        .waitFor();
      // A note ECF refuses: the dialog stays, with what was typed and the reason at the field.
      await dialog.locator('textarea').fill('Read it.');
      await dialog.getByRole('button', { name: 'Continue without the AI review' }).click();
      await until(
        async () => (await dialog.locator('textarea').getAttribute('aria-invalid')) === 'true',
        'the field with the reason',
      );
      expect(await dialog.locator('textarea').inputValue()).toBe('Read it.');
      expect(await page.getByText(/in at least 10 characters/).count()).toBeGreaterThan(0);
      await dialog.locator('textarea').fill('Read the change myself.');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await context.close();
      // Nothing was done: the run is where it was.
      expect((await GET(`${RUNS}/Runs(${repair.ID})`, as('viewer'))).data.status).toBe('failed');
    } finally {
      await sql(
        `DELETE FROM ecf_AgentInvocations WHERE ID = '0d0d0d0d-0000-4000-8000-00000000d0d0'`,
      );
    }
  });

  it('offers on the page of a run what the person may do now, and does it', async () => {
    const { context, page } = await signedIn('developer');
    await page.goto(`${base}/runs/${repair.ID}`);
    await page.getByText('The model did not answer.').first().waitFor();
    await page.getByRole('button', { name: 'Run the step again' }).waitFor();
    expect(await page.getByRole('button', { name: 'Resume' }).count()).toBe(0);

    // A pull request is chosen from the open ones of the repository of the project: the number
    // with the title, the branch and who opened it.
    await page.getByRole('button', { name: 'Attach a pull request' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('[role="combobox"]').click();
    await page.keyboard.press('F4');
    await page.getByText('502 (Total of an order)').waitFor();
    expect(await page.getByText(/^feature\/50\d$/).count()).toBe(2);
    await page.getByText('feature/502').click();
    await dialog.getByRole('button', { name: 'Attach a pull request' }).click();
    await dialog.waitFor({ state: 'hidden' });
    // Where none goes into the branch of the project, the page says so and shows no empty list.
    const pulls = new Map(git.pulls);
    for (const [number, pull] of pulls) {
      git.pulls.set(number, { ...pull, base: { branch: 'release' } });
    }
    forgetOpenPullRequests();
    await page.getByRole('button', { name: 'Attach a pull request' }).click();
    await page.getByText(`No open pull request of ${REPOSITORY} goes into main.`).waitFor();
    await page.getByRole('button', { name: 'OK' }).click();
    git.pulls = pulls;
    forgetOpenPullRequests();

    await page.getByRole('button', { name: 'Pause' }).click();
    await page.getByRole('button', { name: 'Resume' }).waitFor();
    await page.getByText('Paused').first().waitFor();
    expect((await GET(`${RUNS}/Runs(${repair.ID})`, as('viewer'))).data.status).toBe('paused');
    await context.close();

    // A viewer reads the same page and is offered nothing to do.
    const viewer = await signedIn('viewer');
    await viewer.page.goto(`${base}/runs/${repair.ID}`);
    await viewer.page.getByText('Tax of an order').filter({ visible: true }).first().waitFor();
    await viewer.page.getByText('Paused').filter({ visible: true }).first().waitFor();
    expect(await viewer.page.getByRole('button', { name: 'Resume' }).count()).toBe(0);
    // What the run may cost is shown to everybody; raising it is not offered.
    await viewer.page.getByText('Most the run may cost, in US dollars').first().waitFor();
    expect(await viewer.page.getByRole('button', { name: 'Raise the cost limit' }).count()).toBe(0);
    await viewer.context.close();

    // A process admin raises what this one run may cost.
    const owner = await signedIn('process-admin');
    await owner.page.goto(`${base}/runs/${repair.ID}`);
    await owner.page.getByRole('button', { name: 'Raise the cost limit' }).click();
    const raise = owner.page.getByRole('dialog');
    await raise.locator('input').fill('12');
    await raise.getByRole('button', { name: 'Raise the cost limit' }).click();
    await raise.waitFor({ state: 'hidden' });
    await until(
      async () =>
        Number((await GET(`${RUNS}/Runs(${repair.ID})`, as('viewer'))).data.costLimitNow) === 12,
      'the raised limit of the run',
    );
    await owner.context.close();
  });

  it('shows the change of a run with a finding at its line', async () => {
    const { context, page } = await signedIn('viewer');
    await page.goto(`${base}/runs/${approval.ID}?path=${encodeURIComponent(CLASS)}&line=3`);
    await page.getByText('zcl_tax.clas.abap').first().waitFor();
    await page.getByText('1 finding').waitFor();
    await page.locator('.ecfZone').getByText('No range check').waitFor();
    // The diff is there: the editor marks the lines that were added.
    await page.locator('.monaco-diff-editor .line-insert').first().waitFor();
    expect(await page.locator('.monaco-diff-editor').count()).toBe(1);
    await context.close();
  });

  it('tells a person at the bell what waits for them, and lets them switch that off', async () => {
    const { context, page } = await signedIn('reviewer');
    await page.goto(`${base}/ui/`);
    // One thing is new: the approval that waits.
    await page.locator('.ecfBell .sapMBadgeIndicator[data-badge="1"]').waitFor();
    await page.locator('.ecfBell').click();
    const note = page.locator('.sapMNLI').filter({ hasText: 'Net amount of an invoice' });
    await note.getByText(/^Approve and merge: Pull request \d+/).waitFor();
    // Seen now: the bell counts what comes after.
    await until(
      async () =>
        (
          (await GET(`${RUNS}/notifications()`, as('reviewer'))).data.value as { seen: boolean }[]
        ).every((entry) => entry.seen),
      'the notifications to be noted as seen',
    );
    await note.click();
    await page.waitForURL(new RegExp(`Runs\\(${approval.ID}\\)`));

    // Switched off in the settings, it is no longer told.
    await page.locator('.ecfUser').click();
    await page.locator('.sapMPopover').getByText('Settings', { exact: true }).click();
    await page.locator('.ecfSettingsAreas').getByText('Notifications', { exact: true }).click();
    await page
      .getByText('Something waits for me: an approval, a start, a change, a check that is outdated')
      .click();
    await page.getByRole('button', { name: 'Save' }).click();
    await until(
      async () => (await GET(`${RUNS}/me()`, as('reviewer'))).data.notifyWaiting === false,
      'the switch to be kept',
    );
    await page.locator('.ecfBell').click();
    await page.locator('.sapMListNoDataText').getByText('Nothing to tell you now').waitFor();
    await context.close();
  });

  it('lets a system admin set the installation up, and a process admin activate a template', async () => {
    // Nobody else is offered the page, and the page says so to who opens it by its address.
    const viewer = await signedIn('viewer');
    await viewer.page.goto(`${base}/ui/`);
    await viewer.page.locator('.ecfTile').filter({ hasText: 'My work' }).waitFor();
    expect(
      await viewer.page.locator('.ecfTile').filter({ hasText: 'Administration' }).count(),
    ).toBe(0);
    await viewer.page.goto(`${base}/ui/#/Administration`);
    await viewer.page.getByText('This page is for system admins and process admins.').waitFor();
    await viewer.context.close();

    const { context, page } = await signedIn('system-admin');
    await page.goto(`${base}/ui/`);
    await page.locator('.ecfTile').filter({ hasText: 'Administration' }).click();
    await page.getByText('Connections of the installation').waitFor();
    const connection = (name: string) => page.locator('tr').filter({ hasText: name });
    await connection('SAP Cloud ALM').getByText('Connected', { exact: true }).waitFor();
    await connection('Model for agents in the backend')
      .getByText('Connected', { exact: true })
      .waitFor();
    await page.getByText('No system is connected').waitFor();

    // A project of Cloud ALM is connected by its id, and then its repository.
    const projectId = '00000000-0000-0000-0014-000000000099';
    // A name with braces: text from Cloud ALM that a page must show as text, wherever it is.
    port.projects.set(projectId, { id: projectId, name: 'Orders {2027}' });
    port.teams.set(projectId, ['lead@example.com', 'tester{1}@example.com']);
    await page.getByRole('button', { name: 'Connect project' }).click();
    const dialog = page.locator('.sapMDialog');
    await dialog.locator('input').fill('not-a-project');
    await dialog.getByRole('button', { name: 'Connect' }).click();
    // What ECF refuses, it says, and the dialog stays.
    await page.locator('.sapMMessageBoxError').waitFor();
    await page.locator('.sapMMessageBoxError').getByRole('button').first().click();
    // The project is chosen by its name from those Cloud ALM shows, and not from those that
    // are connected already.
    await dialog.locator('input').fill('Orders');
    expect(await page.getByRole('option', { name: /^Project 1/ }).count()).toBe(0);
    await page.getByRole('option', { name: /^Orders \{2027\}/ }).click();
    await dialog.getByRole('button', { name: 'Connect' }).click();
    // By its id: the name of the repository of the other projects says "orders" as well.
    const row = page.locator('tr').filter({ hasText: projectId });
    await row.waitFor();
    await row.getByRole('button').click();
    await page.locator('.sapMMenu, .sapUiMnu').getByText('Repository', { exact: true }).click();
    await dialog.getByText('Orders {2027}', { exact: true }).waitFor();
    // The repository is chosen from those the provider shows, and the branch from its branches.
    await dialog.locator('input').first().fill(REPOSITORY.slice(0, 4));
    await page.getByRole('option', { name: new RegExp(`^${REPOSITORY}`) }).click();
    await dialog.locator('input').nth(1).click();
    await page.keyboard.press('F4');
    await page.getByRole('option', { name: /^main\s*Protected/ }).click();
    await dialog.getByRole('button', { name: 'Connect' }).click();
    await page
      .getByText(/Connected\. A change to main needs a pull request and 1 approval/)
      .waitFor();
    await page.locator('.sapMMessageBoxInfo').getByRole('button').first().click();
    await row.getByText(`${REPOSITORY}, pull requests go to main`).waitFor();
    // An empty name disconnects the repository, and not without a question.
    await row.getByRole('button').click();
    await page.locator('.sapMMenu, .sapUiMnu').getByText('Repository', { exact: true }).click();
    await dialog.locator('input').first().fill('');
    await dialog.getByRole('button', { name: 'Connect' }).click();
    await page
      .getByText(`Disconnect the repository ${REPOSITORY} from Orders {2027}?`, { exact: false })
      .waitFor();
    await page.locator('.sapMMessageBox').getByRole('button', { name: 'Cancel' }).click();
    await page.locator('.sapMMessageBox').waitFor({ state: 'detached' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    await row.getByText(`${REPOSITORY}, pull requests go to main`).waitFor();
    // Where the provider cannot be asked for its repositories, the dialog says so and the name
    // is typed; the same for the projects of Cloud ALM.
    const repositories = git.repositories;
    git.repositories = async () => {
      throw new Error('rate limit reached');
    };
    await row.getByRole('button').click();
    await page.locator('.sapMMenu, .sapUiMnu').getByText('Repository', { exact: true }).click();
    await dialog
      .getByText(
        /The repositories could not be listed: Git for tests did not give its repositories: rate limit reached/,
      )
      .waitFor();
    expect(await dialog.locator('input').first().inputValue()).toBe(REPOSITORY);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    git.repositories = repositories;
    port.failure = new Error('Cloud ALM answered 503');
    await page.getByRole('button', { name: 'Connect project' }).click();
    await dialog
      .getByText(/The projects of Cloud ALM could not be listed: Cloud ALM did/)
      .waitFor();
    await dialog.getByText('Id of the Cloud ALM project').waitFor();
    port.failure = undefined;
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });

    // Who sees the project: its team of Cloud ALM, read when it was connected, and whom the
    // system admin decides about.
    await row.getByText(/Team of Cloud ALM read/).waitFor();
    await row.getByRole('button').click();
    await page.locator('.sapMMenu, .sapUiMnu').getByText('People', { exact: true }).click();
    const people = page.locator('.sapMDialog');
    const person = (name: string) => people.locator('tr').filter({ hasText: name });
    await person('lead@example.com').getByText('Team of Cloud ALM').waitFor();
    await person('lead@example.com').getByText('Yes', { exact: true }).waitFor();
    // An address with braces is shown as it is.
    await person('tester{1}@example.com').waitFor();
    // Granted to somebody no team names, refused to somebody of the team, and taken back.
    await people.locator('input').fill('Guest@Example.com');
    await people.getByRole('button', { name: 'Grant' }).click();
    await person('guest@example.com')
      .getByText(/Granted by system-admin/)
      .waitFor();
    await person('lead@example.com').getByRole('button', { name: 'Refuse' }).click();
    await person('lead@example.com')
      .getByText(/Refused by system-admin/)
      .waitFor();
    await person('lead@example.com').getByText('No', { exact: true }).waitFor();
    await person('lead@example.com').getByRole('button', { name: 'Take back' }).click();
    await person('lead@example.com').getByText('Yes', { exact: true }).waitFor();
    await person('guest@example.com').getByRole('button', { name: 'Take back' }).click();
    await person('guest@example.com').waitFor({ state: 'detached' });
    // What ECF refuses, it says.
    await people.locator('input').fill('two words');
    await people.getByRole('button', { name: 'Grant' }).click();
    await page.locator('.sapMMessageBoxError').waitFor();
    await page.locator('.sapMMessageBoxError').getByRole('button').first().click();
    // A team larger than a list of UI5 shows unless told otherwise is listed whole.
    port.teams.set(
      projectId,
      Array.from({ length: 120 }, (_, n) => `member${n}@example.com`),
    );
    await people.getByRole('button', { name: 'Read team now' }).click();
    await person('member119@example.com').waitFor();
    expect(
      await people
        .locator('tr')
        .filter({ hasText: /member\d+@example\.com/ })
        .count(),
    ).toBe(120);
    // An empty field asks the backend nothing, and the enter key does what the button does.
    await people.locator('input').fill('');
    await people.locator('input').press('Enter');
    await people.getByText('Enter a value.').first().waitFor({ state: 'attached' });
    expect(await page.locator('.sapMMessageBoxError').count()).toBe(0);
    // The team is read again when asked.
    port.teams.set(projectId, ['lead@example.com']);
    await people.getByRole('button', { name: 'Read team now' }).click();
    await person('tester{1}@example.com').waitFor({ state: 'detached' });
    await people.getByRole('button', { name: 'Close' }).click();
    await people.waitFor({ state: 'detached' });

    // Whose approval counts in a pull request.
    await page.getByRole('button', { name: 'Add account' }).click();
    const fields = dialog.locator('input');
    await fields.nth(0).fill('octo-reviewer');
    await fields.nth(1).fill('4711');
    await fields.nth(2).fill('reviewer');
    await dialog.getByRole('button', { name: 'Save' }).click();
    const account = page.locator('tr').filter({ hasText: 'octo-reviewer' });
    await account.getByText('4711').waitFor();
    await account.getByText('Reviewer', { exact: true }).waitFor();
    await account.getByRole('button').click();
    await page.locator('.sapMMessageBox').getByRole('button', { name: 'Remove' }).click();
    await account.waitFor({ state: 'detached' });

    // A read that stored what it could and left work items out is a warning, not a failure.
    await sql(
      `UPDATE ecf_ReadCursors SET lastAttemptAt = now(), consecutiveFailures = 1,
              lastError = '1 work item(s) of Cloud ALM could not be read and were left out; the others were stored. 4711: no title'
        WHERE project_ID = '${projectId}' AND kind = 'task'`,
    );
    await sql(
      `UPDATE ecf_ReadCursors SET lastSuccessAt = lastAttemptAt WHERE project_ID = '${projectId}' AND kind = 'task'`,
    );
    await page.getByRole('button', { name: 'Read again' }).click();
    await row.getByText(/^Read .*, not everything: 1 work item\(s\) of Cloud ALM/).waitFor();
    expect(await row.getByText(/^Failed:/).count()).toBe(0);
    await sql(
      `UPDATE ecf_ReadCursors SET consecutiveFailures = 0, lastError = NULL WHERE project_ID = '${projectId}'`,
    );

    // What the backend still has to do: a task that failed ten times is parked, with its reason.
    await page.getByText('Work of the backend').waitFor();
    await sql(
      `INSERT INTO cds_outbox_Messages (ID, timestamp, target, task, attempts, lastError)
       VALUES (gen_random_uuid(), now() - interval '1 hour', 'queue', 'ecf-cloud-alm-reading', 10, 'Cloud ALM answered 503')`,
    );
    await page.getByRole('button', { name: 'Read again' }).click();
    const parked = page.locator('tr').filter({ hasText: 'Reading of Cloud ALM' });
    await parked.getByText('Parked after 10 attempts').waitFor();
    await parked.getByText('Cloud ALM answered 503').waitFor();
    await sql(`DELETE FROM cds_outbox_Messages WHERE task = 'ecf-cloud-alm-reading'`);

    // The switch that stops all agents, and back.
    await page.getByRole('button', { name: 'Stop all agents' }).click();
    await page.locator('.sapMMessageBox').getByRole('button', { name: 'Stop all agents' }).click();
    await page.getByText('All agents are stopped').waitFor();
    // The tile of the administration says so on the home page of who can allow them again.
    const home = await context.newPage();
    await home.goto(`${base}/ui/`);
    await home
      .locator('.ecfTile')
      .filter({ hasText: 'Administration' })
      .getByText('Agents are stopped')
      .waitFor();
    await home.close();
    expect(
      (await sql("SELECT value FROM ecf_Settings WHERE name = 'agents.stopped'")).rows,
    ).toEqual([{ value: 'true' }]);
    await page.getByRole('button', { name: 'Allow agents again' }).click();
    await page
      .locator('.sapMMessageBox')
      .getByRole('button', { name: 'Allow agents again' })
      .click();
    await page.getByText('Agents may run').waitFor();
    await context.close();

    // A process admin sees the projects with their templates, checks one and activates it.
    const owner = await signedIn('process-admin');
    await owner.page.goto(`${base}/ui/#/Administration`);
    const orders = owner.page.locator('tr').filter({ hasText: projectId });
    await orders.waitFor();
    expect(await owner.page.getByText('Connections of the installation').count()).toBe(0);
    await orders.getByRole('button').click();
    await owner.page
      .locator('.sapMMenu, .sapUiMnu')
      .getByText('Process template', { exact: true })
      .click();
    const template = owner.page.locator('.sapMDialog');
    await template.getByRole('button', { name: 'Check' }).click();
    await template.getByText('The template can be activated.').waitFor();
    await template.getByRole('button', { name: 'Activate' }).click();
    await orders.getByText('views (requirement)').waitFor();
    expect(
      (
        await sql(
          `SELECT template FROM ecf_TemplateActivations WHERE project_ID = '${projectId}' AND active`,
        )
      ).rows,
    ).toEqual([{ template: 'views' }]);
    await owner.context.close();
  });

  it('shows an auditor the audit record: verified, searched, one event in full, and exported', async () => {
    const viewer = await signedIn('viewer');
    await viewer.page.goto(`${base}/ui/`);
    await viewer.page.locator('.ecfTile').filter({ hasText: 'My work' }).waitFor();
    expect(await viewer.page.locator('.ecfTile').filter({ hasText: 'Audit record' }).count()).toBe(
      0,
    );
    await viewer.page.goto(`${base}/ui/#/Audit`);
    await viewer.page.getByText('This page is for auditors.').waitFor();
    await viewer.context.close();

    const { context, page } = await signedIn('auditor');
    await page.goto(`${base}/ui/`);
    await page.locator('.ecfTile').filter({ hasText: 'Audit record' }).click();
    // Nobody had it verified in this test yet. Now it is, and it is intact.
    await page.getByText('Not verified yet').waitFor();
    await page.getByRole('button', { name: 'Verify now' }).click();
    await page.getByText('Intact', { exact: true }).waitFor();
    const all = Number((await sql('SELECT count(*)::int AS n FROM ecf_AuditEvents')).rows[0]?.n);
    await page.getByText(new RegExp(`^${all} events verified on .* by auditor\\.`)).waitFor();
    await page.getByText(`of ${all}, newest first`).waitFor();

    // What a system admin did a test before this one is in the record, and found by a search.
    await page.locator('.sapMSF input').fill('agents.');
    await page.locator('.sapMSF input').press('Enter');
    await page.getByText('Events (2 of 2, newest first)').waitFor();
    const stopped = page.locator('tr').filter({ hasText: 'agents.stopped' });
    await stopped.getByText('system-admin', { exact: true }).waitFor();
    await stopped.getByText('agents.stopped').click();
    const event = page.locator('.sapMDialog');
    await event.getByText('Hash of the event before').waitFor();
    await event.getByText('agents.stopped').waitFor();
    await event.getByRole('button', { name: 'Close' }).click();
    await event.waitFor({ state: 'detached' });

    // The details of an event are JSON. Their braces are shown, not read as an instruction.
    await page.locator('.sapMSF input').fill('project.connected');
    await page.locator('.sapMSF input').press('Enter');
    await page
      .locator('tr')
      .filter({ hasText: '00000000-0000-0000-0014-000000000099' })
      .getByText('project.connected')
      .click();
    await event.getByText('"name": "Orders {2027}"').waitFor();
    await event.getByRole('button', { name: 'Close' }).click();
    await event.waitFor({ state: 'detached' });
    await page.locator('.sapMSF input').fill('agents.');
    await page.locator('.sapMSF input').press('Enter');
    await page.getByText('Events (2 of 2, newest first)').waitFor();

    // The export holds the events that match, oldest first, as they are written.
    const saved = page.waitForEvent('download');
    await page.locator('[id$="--auditExport"]').click();
    const file = await (await saved).path();
    const lines = readFileSync(file, 'utf8')
      .replace(/^\uFEFF/, '')
      .split('\r\n');
    expect(lines[0]).toBe(
      'sequence,time,actorKind,actorId,action,subjectType,subjectId,details,previousHash,hash',
    );
    expect(lines.slice(1).map((line) => line.split(',')[4])).toEqual([
      '"agents.stopped"',
      '"agents.allowed"',
    ]);
    await context.close();
  });

  it('says so in the frame when a person has no role, or the backend does not answer', async () => {
    // Signed in without a role of ECF: the backend refuses, and no empty frame is shown.
    const none = await signedIn('viewer');
    await none.page.route('**/odata/v4/run/me()', (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: '403', message: 'Forbidden' } }),
      }),
    );
    await none.page.goto(`${base}/ui/`);
    await none.page.getByText('You have no access to Enterprise Cloud Factory').waitFor();
    await none.page.getByText(/your user has no role of Enterprise Cloud Factory/).waitFor();
    expect(await none.page.locator('.ecfTile').count()).toBe(0);
    expect(await none.page.locator('.ecfEntries').count()).toBe(0);
    await none.context.close();

    // The backend fails: said, with a way to try again, which then works.
    const down = await signedIn('viewer');
    let failing = true;
    await down.page.route('**/odata/v4/run/me()', (route) =>
      failing ? route.fulfill({ status: 503, body: 'Service Unavailable' }) : route.continue(),
    );
    await down.page.goto(`${base}/ui/`);
    await down.page.getByText('Enterprise Cloud Factory does not answer').waitFor();
    failing = false;
    await down.page.getByRole('button', { name: 'Try again' }).click();
    await down.page.locator('.ecfTile').filter({ hasText: 'My work' }).waitFor();
    await down.context.close();

    // A page of ECF's own tells a failure of the backend from something that is not there.
    const item = (await GET(`${RUNS}/Runs(${approval.ID})?$select=workItem`, as('viewer'))).data
      .workItem as string;
    const viewer = await signedIn('viewer');
    let broken = true;
    await viewer.page.route('**/Requirements(*)/page()', (route) =>
      broken ? route.fulfill({ status: 500, body: 'Internal Server Error' }) : route.continue(),
    );
    await viewer.page.goto(`${base}/ui/#/Requirements('${item}')`);
    await viewer.page.getByText('ECF did not answer. Try again in a moment.').waitFor();
    broken = false;
    await viewer.page.getByRole('button', { name: 'Try again' }).click();
    await viewer.page.getByText('Net amount of an invoice').first().waitFor();
    await viewer.page.goto(`${base}/ui/#/Requirements('00000000-0000-0000-0000-00000000dead')`);
    await viewer.page
      .getByText('ECF has not read such a requirement, or you do not reach its project.')
      .waitFor();
    await viewer.context.close();
  });

  it('speaks English with the formats of the person, and follows a run that moves', async () => {
    // A browser set to German: the texts of UI5 are English as those of ECF, dates are German.
    const context = await browser.newContext({
      httpCredentials: { username: 'viewer', password: '' },
      viewport: { width: 1500, height: 900 },
      locale: 'de-DE',
    });
    const page = await context.newPage();
    await page.goto(`${base}/ui/#/Runs`);
    await page.getByText('Net amount of an invoice').first().waitFor();
    await page.getByRole('button', { name: 'Go', exact: true }).waitFor();
    await page
      .getByText(/^\d{1,2}\.\d{1,2}\.\d{4}, \d{2}:\d{2}/)
      .first()
      .waitFor();
    // The states of a run in the words of every list, and its kind in words.
    await page.getByText('Waits for approval').first().waitFor();
    expect(await page.getByText('awaiting-decision').count()).toBe(0);

    // The page of a run asks whether the run moved, and reads again when it did.
    await page.goto(`${base}/ui/#/Runs(${approval.ID})`);
    await page.getByText('Waits for approval').filter({ visible: true }).first().waitFor();
    // Its parts name their codes in words.
    await page.getByText('Awaiting decision').first().waitFor({ state: 'attached' });
    await page.waitForTimeout(1500);
    await POST(`${RUNS}/Runs(${approval.ID})/pause`, {}, as('developer'));
    try {
      await page.getByText('Paused').filter({ visible: true }).first().waitFor({ timeout: 45_000 });
    } finally {
      await POST(`${RUNS}/Runs(${approval.ID})/resume`, {}, as('developer'));
    }
    await context.close();
  });

  it('offers to start a run only to who may, and lists the run that was started', async () => {
    // A viewer may not start a run, and is not offered it.
    const viewer = await signedIn('viewer');
    await viewer.page.goto(`${base}/ui/#/Runs`);
    await viewer.page.getByText('Tax of an order').first().waitFor();
    expect(await viewer.page.getByRole('button', { name: 'Start a run' }).count()).toBe(0);
    // Nor the pages of the administration and the audit record among the entries.
    expect(await viewer.page.locator('.ecfEntries').getByText('Administration').count()).toBe(0);
    await viewer.context.close();

    // The run of the second requirement ends, so that another one can be started for it.
    const item = (await GET(`${RUNS}/Runs(${repair.ID})?$select=workItem`, as('viewer'))).data
      .workItem as string;
    await POST(`${RUNS}/Runs(${repair.ID})/cancel`, {}, as('developer'));
    const { context, page } = await signedIn('developer');
    await page.goto(`${base}/ui/#/Runs`);
    await page.getByText('Tax of an order').first().waitFor();
    const rows = () => page.locator('tr').filter({ hasText: 'Tax of an order' }).count();
    expect(await rows()).toBe(1);
    await page.getByRole('button', { name: 'Start a run' }).click();
    const dialog = page.getByRole('dialog');
    // The kind is chosen from a list of words, not typed as a code.
    const kind = dialog.getByRole('combobox').first();
    await kind.click();
    await kind.fill('Requirement');
    await kind.press('Tab');
    const workItem = dialog.locator('input').nth(1);
    await workItem.fill(item);
    await workItem.press('Tab');
    await dialog.getByRole('button', { name: 'Start a run' }).click();
    await dialog.waitFor({ state: 'hidden' });
    // The list is read again: the new run is there without a press on "Go".
    await until(async () => (await rows()) === 2, 'the started run in the list');

    await context.close();

    // So it is when a person comes back to a list they saw before: what happened meanwhile is
    // in it.
    const newest = (
      await GET(
        `${RUNS}/Runs?$filter=workItem eq '${item}'&$orderby=startedAt desc&$top=1`,
        as('viewer'),
      )
    ).data.value[0] as Run;
    const back = await signedIn('viewer');
    await back.page.goto(`${base}/ui/#/Runs`);
    const stopped = () =>
      back.page
        .locator('tr')
        .filter({ hasText: 'Tax of an order' })
        .filter({ hasText: 'Stopped' })
        .count();
    await until(async () => (await stopped()) === 1, 'the list with one stopped run');
    await back.page.locator('.ecfEntries').getByText('Requirements').click();
    await back.page.waitForURL(/#\/?Requirements/);
    await back.page.getByText('Tax of an order').filter({ visible: true }).first().waitFor();
    await POST(`${RUNS}/Runs(${newest.ID})/cancel`, {}, as('developer'));
    await back.page.locator('.ecfEntries').getByText('Runs', { exact: true }).click();
    await until(async () => (await stopped()) === 2, 'the run that was stopped meanwhile');
    await back.context.close();
  });

  it('says on the page of a feature that its check is outdated, and has it checked again with one press', async () => {
    const row = (
      await GET(`${RUNS}/Runs(${approval.ID})?$select=workItem,project_ID,displayId`, as('viewer'))
    ).data as { workItem: string; project_ID: string; displayId: string };
    const feature = `${row.workItem.slice(0, 20)}ffff${row.workItem.slice(24)}`;
    // The check of the feature covers two requests. Then the run of a requirement deployed a
    // later change into one of them.
    const [kept] = (
      await sql(
        `SELECT a.ID, a.run_ID FROM ecf_Artifacts a JOIN ecf_Runs r ON r.ID = a.run_ID
         WHERE a.kind = 'transport-check' AND r.workItem = '${feature}'`,
      )
    ).rows;
    const check = await beginFeatureCheck({
      run: kept.run_id,
      feature,
      system: 'DEV',
      requests: ['DEVK900001', 'DEVK900009'],
    });
    await endFeatureCheck(check, kept.id, new Date().toISOString());
    await outdateChecks({
      system: 'DEV',
      request: 'DEVK900001',
      by: { run: approval.ID, stage: 'review' },
      objects: ['CLAS ZCL_TAX', 'CLAS ZCL_NET'],
    });

    // Everybody reads it: at the top of the page of the feature, in the line of the check, and
    // in the list. A viewer is not offered the check.
    const viewer = await signedIn('viewer');
    await viewer.page.goto(`${base}/ui/#/Features('${feature}')`);
    await viewer.page
      .getByText(
        new RegExp(
          `^The check of .+ is outdated: the run of ${row.displayId} wrote 2 object\\(s\\) into DEVK900001 on .+\\. What the transport request holds now was not checked\\.$`,
        ),
      )
      .waitFor();
    await viewer.page
      .getByText('Outdated, was: Failed: the checks of the system', { exact: true })
      .waitFor();
    // Where the feature stands, at the top, is what the list says as well.
    await viewer.page.locator('[id$="--inEcf"]').getByText('Check outdated').waitFor();
    expect(
      await viewer.page
        .getByRole('link', { name: 'See the run that wrote', exact: true })
        .getAttribute('href'),
    ).toBe(`#/Runs(${approval.ID})`);
    expect(await viewer.page.getByRole('button', { name: 'Check again' }).count()).toBe(0);
    await viewer.page.goto(`${base}/ui/#/Features`);
    await viewer.page.getByText('Check outdated').first().waitFor();
    await viewer.context.close();

    // A developer is told at the bell, and gets from there to the feature.
    templates.put('feature-views', FEATURE_TEMPLATE, { 'roles/reviewer.md': 'You review.' });
    await POST(
      '/odata/v4/template/activate',
      { project: row.project_ID, template: 'feature-views' },
      as('process-admin'),
    );
    const { context, page } = await signedIn('developer');
    await page.goto(`${base}/ui/`);
    await page.locator('.ecfBell').click();
    const note = page.locator('.sapMNLI').filter({ hasText: 'Check the feature again' });
    await note
      .getByText(
        new RegExp(
          `The run of ${row.displayId} wrote 2 object\\(s\\) into the transport request DEVK900001`,
        ),
      )
      .waitFor();
    await note.click();
    await page.waitForURL(/Features\('/);
    // One press starts the check of the feature; the page then says that it is under way, and
    // offers no second one.
    const runsOfFeature = async () =>
      (await sql(`SELECT 1 FROM ecf_Runs WHERE kind = 'feature' AND workItem = '${feature}'`)).rows
        .length;
    expect(await runsOfFeature()).toBe(1);
    const again = page.getByRole('button', { name: 'Check again' });
    await again.click();
    await until(async () => (await runsOfFeature()) === 2, 'the check that was started');
    await page.getByText('A check of the feature is under way.').waitFor();
    await until(async () => !(await again.isVisible()), 'the button to go');
    expect(await runsOfFeature()).toBe(2);
    await context.close();
  });

  it('shows the code of a feature as the branch holds it when a person comes back to the page', async () => {
    const { workItem } = (await GET(`${RUNS}/Runs(${approval.ID})?$select=workItem`, as('viewer')))
      .data as { workItem: string };
    const feature = `${workItem.slice(0, 20)}ffff${workItem.slice(24)}`;
    const { context, page } = await signedIn('viewer');
    await page.goto(`${base}/ui/#/Features('${feature}')`);
    const code = page.locator('.monaco-diff-editor .modified-in-monaco-diff-editor');
    await code.getByText('zcl_tax').first().waitFor();
    expect(await code.getByText('gross').count()).toBe(0);
    await page.locator('.ecfEntries').getByText('Features').click();
    await page.waitForURL(/#\/?Features($|\?)/);
    // A pull request was merged meanwhile.
    const merged = '7'.repeat(40);
    git.revisions.set(merged, { [CLASS]: AFTER.replace('METHODS net.', 'METHODS gross.') });
    git.branches.set('main', merged);
    try {
      await page.locator('tr').filter({ hasText: 'Net amounts' }).getByText('Net amounts').click();
      await page.waitForURL(/Features\(/);
      await code.getByText('gross').first().waitFor();
    } finally {
      git.branches.delete('main');
    }
    await context.close();
  });

  it('shows a page that is opened again from its top, and one a person goes back to where they left it', async () => {
    const { context, page } = await signedIn('viewer');
    await page.setViewportSize({ width: 1300, height: 500 });
    await page.goto(`${base}/ui/`);
    await page.locator('.ecfEntries').getByText('Features').click();
    const shown = page.locator('[id$="--feature-cont"]');
    const position = () => shown.evaluate((element) => Math.round(element.scrollTop));
    const row = page.locator('tr').filter({ hasText: 'Net amounts' }).getByText('Net amounts');
    const scrollDown = async () => {
      await page.locator('[id$="--openRun"]').waitFor({ state: 'attached' });
      await until(async () => {
        await shown.evaluate((element) => element.scrollTo(0, 300));
        return (await position()) === 300;
      }, 'the page to be scrolled');
      // The framework notes where the page was left when the scrolling has ended.
      await page.waitForTimeout(400);
    };

    await row.click();
    await scrollDown();
    await page.locator('.ecfEntries').getByText('Features').click();
    await page.waitForURL(/#\/?Features($|\?)/);
    await row.click();
    await page.waitForURL(/Features\(/);
    await shown.waitFor();
    await until(async () => (await position()) === 0, 'the page to begin at its top');

    // Back and forward with the browser: where the person was.
    await scrollDown();
    await page.goBack();
    await page.waitForURL(/#\/?Features($|\?)/);
    await shown.waitFor({ state: 'hidden' });
    await page.goForward();
    await page.waitForURL(/Features\(/);
    await shown.waitFor();
    await page.waitForTimeout(1000);
    expect(await position()).toBe(300);

    // The page of a run, which the framework builds, does the same.
    const runs = page.locator('[id$="--fe::ObjectPage-opwrapper"]');
    await page.locator('[id$="--openRun"]').click();
    await runs.waitFor();
    const at = () => runs.evaluate((element) => Math.round(element.scrollTop));
    await until(async () => {
      await runs.evaluate((element) => element.scrollTo(0, 400));
      return (await at()) > 200;
    }, 'the page of the run to be scrolled');
    await page.waitForTimeout(400);
    await page.locator('.ecfEntries').getByText('Features').click();
    await row.click();
    await page.locator('[id$="--openRun"]').click();
    await runs.waitFor();
    await until(async () => (await at()) < 50, 'the page of the run to begin at its top');
    await context.close();
  });

  it('goes back through the pages a person visited, with the browser and with the arrow of a page', async () => {
    const { context, page } = await signedIn('viewer');
    const at = (address: RegExp) => page.waitForURL((url) => address.test(url.hash));
    const menu = (text: string) =>
      page.locator('.ecfEntries').getByText(text, { exact: true }).click();
    // A row with something in it: a list the framework left without its data has none.
    const row = page.locator('tr.sapMListTblRow:visible').filter({ hasText: /\w/ });
    // Shown, not only in the address: a step back within milliseconds of a step the framework
    // does not follow, and no person takes it.
    const runShown = page.locator('[id$="--fe::ObjectPage-opwrapper"]');
    const openRun = page.locator('[id$="--openRun"]');
    const arrow = page.locator('.sapMNavBackBtn:visible, button[title="Back"]:visible');
    const FEATURES = /^#\/?Features($|\?)/;
    const FEATURE = /^#\/?Features\([^)]*\)/;
    const RUN = /^#\/?Runs\([^)]*\)/;
    const RUNS_LIST = /^#\/?Runs($|\?)/;
    const REQUIREMENTS = /^#\/?Requirements($|\?)/;

    await page.goto(`${base}/ui/`);
    await menu('Features');
    await row.getByText('Net amounts').first().click();
    await at(FEATURE);
    await openRun.click();
    await at(RUN);
    await runShown.waitFor();
    await menu('Requirements');
    await at(REQUIREMENTS);
    await row.first().waitFor();
    await menu('Runs');
    await at(RUNS_LIST);
    await row.first().waitFor();

    // Back the whole way, and every list has its rows.
    await page.goBack();
    await at(REQUIREMENTS);
    await row.first().waitFor();
    await page.goBack();
    await at(RUN);
    await page.goBack();
    await at(FEATURE);
    await openRun.waitFor();
    await page.goBack();
    await at(FEATURES);
    await row.first().waitFor();
    await page.goBack();
    await at(/^(#\/?)?$/);
    await page.goForward();
    await at(FEATURES);
    await page.goForward();
    await at(FEATURE);

    // On from there: what was ahead is gone, and the arrow goes where the person came from.
    await openRun.click();
    await at(RUN);
    await runShown.waitFor();
    await page.goBack();
    await at(FEATURE);
    await arrow.first().click();
    await at(FEATURES);
    await row.first().waitFor();

    // A filter of a list is no page of its own: one step back leaves the list.
    await menu('Requirements');
    await at(REQUIREMENTS);
    await row.first().waitFor();
    const search = page.locator('input[type="search"]:visible').first();
    await search.fill('Net');
    await search.press('Enter');
    await row.first().waitFor();
    await page.waitForTimeout(1000);
    await page.goBack();
    await at(FEATURES);
    await row.first().waitFor();
    // Also after a reload.
    await page.reload();
    await row.first().waitFor();
    await page.goBack();
    await at(/^(#\/?)?$/);
    await context.close();
  });

  it('keeps the search, a filter and the tab of a list when the page is loaded again', async () => {
    const { context, page } = await signedIn('viewer');
    const row = page.locator('tr.sapMListTblRow:visible').filter({ hasText: /\w/ });
    const empty = page.locator('.sapMIllustratedMessage:visible, .sapMListNoData:visible').first();
    const search = page.locator('input[type="search"]:visible').first();
    const status = page.locator('[id*="FilterField::statusText"] input:visible').first();
    const tab = page.locator('[role="tab"]:visible').filter({ hasText: /^All/ }).first();
    const chosen = () => tab.getAttribute('aria-selected');
    const keptNow = (text: string) =>
      vi.waitFor(
        async () =>
          expect(await page.evaluate("window.sessionStorage.getItem('ecf.lists')")).toContain(text),
        { timeout: 10_000 },
      );

    const failed: string[] = [];
    page.on('console', (message) => {
      if (message.text().includes('did not get back')) failed.push(message.text());
    });

    await page.goto(`${base}/ui/#/Requirements`);
    await row.first().waitFor();
    await tab.click();
    await search.fill('zzz nothing is called so');
    await search.press('Enter');
    await empty.waitFor();
    await keptNow('zzz nothing');
    await page.reload();
    await search.waitFor();
    await vi.waitFor(
      async () => expect(await search.inputValue()).toBe('zzz nothing is called so'),
      { timeout: 10_000 },
    );
    await empty.waitFor();
    expect(await chosen()).toBe('true');
    await tab.filter({ hasText: 'All (0)' }).waitFor();

    // A search that was taken back stays so, and a filter of the bar comes back as well.
    await search.fill('');
    await search.press('Enter');
    await row.first().waitFor();
    await status.fill('No such status');
    await status.press('Enter');
    await empty.waitFor();
    await keptNow('No such status');
    await page.reload();
    const bar = page.locator('[id*="FilterField::statusText"]:visible').first();
    await bar.filter({ hasText: 'No such status' }).waitFor();
    await empty.waitFor();
    expect(await search.inputValue()).toBe('');

    // Another list, and another tab of the browser, know nothing of it.
    await page.locator('.ecfEntries').getByText('Features', { exact: true }).click();
    await page.waitForURL(/#\/?Features($|\?)/);
    await row.first().waitFor();
    const other = await context.newPage();
    await other.goto(`${base}/ui/#/Requirements`);
    await other.locator('tr.sapMListTblRow:visible').filter({ hasText: /\w/ }).first().waitFor();

    // Also where a list has tabs and no filters.
    const second = page.locator('[role="tab"][aria-controls*="::Work--"]').last();
    await page.locator('.ecfEntries').getByText('My work', { exact: true }).click();
    await page.waitForURL(/#\/?Work($|\?)/);
    await second.click();
    await keptNow('"Work"');
    await page.reload();
    await vi.waitFor(
      async () => {
        expect(await second.getAttribute('aria-selected')).toBe('true');
        expect(await second.textContent()).toMatch(/\(\d+\)/);
      },
      { timeout: 10_000 },
    );
    expect(failed).toEqual([]);
    await context.close();
  });

  it('leads from a page opened by its address to the list above it', async () => {
    const { context, page } = await signedIn('viewer');
    const { workItem } = (await GET(`${RUNS}/Runs(${approval.ID})?$select=workItem`, as('viewer')))
      .data as { workItem: string };
    const arrow = page.locator('.sapMNavBackBtn:visible, button[title="Back"]:visible');
    for (const [address, above] of [
      [`Requirements('${workItem}')`, /^#\/?Requirements($|\?)/],
      [`Runs(${approval.ID})/change`, /^#\/?Runs\([^)]*\)($|\?)/],
    ] as const) {
      await page.goto('about:blank');
      await page.goto(`${base}/ui/#/${address}`);
      await arrow.first().click();
      await page.waitForURL((url) => above.test(url.hash));
    }
    await context.close();
  });

  it('is refused nothing by the content security policy', () => {
    expect([...new Set(refused.map((text) => text.slice(0, 300)))]).toEqual([]);
  });
});

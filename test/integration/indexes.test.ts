/**
 * The indexes a deployment brings (db/postgres/indexes.sql): that each is there, that a
 * deployment can run again, and that the regular readings of the backend can use them.
 */
import { describe, expect, it } from 'vitest';
import { deployDatabase, postgresStatements } from '../../db/deploy.ts';
import { backend } from './support.ts';

const { sql, schema } = backend();

/** The names of the indexes the file creates. */
const named = async () =>
  (await postgresStatements())
    .map((statement) => /CREATE INDEX IF NOT EXISTS (\w+)/.exec(statement)?.[1])
    .filter((name): name is string => name !== undefined);

describe('the indexes of the database', () => {
  it('are all there after a deployment, and a second deployment changes nothing', async () => {
    const wanted = await named();
    expect(wanted.length).toBeGreaterThan(15);
    const there = async () =>
      (
        await sql(`SELECT indexname FROM pg_indexes WHERE schemaname = '${schema}' ORDER BY 1`)
      ).rows.map((row) => row.indexname as string);
    const before = await there();
    expect(wanted.filter((name) => !before.includes(name))).toEqual([]);
    await deployDatabase({ silent: true });
    expect(await there()).toEqual(before);
  });

  it('serve what the backend reads at intervals and before every request', async () => {
    // With the scan of the whole table switched off, the plan names the index it can use.
    const plan = async (query: string) => {
      await sql('SET enable_seqscan = off');
      try {
        return (await sql(`EXPLAIN ${query}`)).rows.map((row) => row['QUERY PLAN']).join('\n');
      } finally {
        await sql('RESET enable_seqscan');
      }
    };
    const readings: [string, string][] = [
      [
        'ecf_steps_open',
        `SELECT ID FROM ecf_StepExecutions WHERE state IN ('pending', 'running', 'waiting')`,
      ],
      ['ecf_jobs_open', `SELECT stepKey FROM ecf_RunnerJobs WHERE state IN ('started', 'taking')`],
      [
        'ecf_transitions_open',
        `SELECT ID FROM ecf_WorkItemTransitions WHERE handledAt IS NULL ORDER BY detectedAt`,
      ],
      [
        'ecf_stages_waiting',
        `SELECT run_ID FROM ecf_StageInstances WHERE state = 'awaiting-decision' AND overdueAt IS NULL AND gateDueAt < now()`,
      ],
      [
        'ecf_stages_of_run',
        `SELECT ID FROM ecf_StageInstances WHERE run_ID = '00000000-0000-0000-0000-000000000000' AND stage = 'review' AND round = 1`,
      ],
      [
        'ecf_expected_writes_open',
        `SELECT ID FROM ecf_ExpectedWrites WHERE kind = 'task' AND workItem = 'x' AND metAt IS NULL`,
      ],
      ['ecf_runs_of_work_item', `SELECT ID FROM ecf_Runs WHERE kind = 'task' AND workItem = 'x'`],
      [
        'ecf_invocations_of_run',
        `SELECT sum(cost) FROM ecf_AgentInvocations WHERE run_ID = '00000000-0000-0000-0000-000000000000'`,
      ],
      [
        'ecf_team_of_person',
        `SELECT project_ID FROM ecf_ProjectTeamMembers WHERE person IN ('a@example.com')`,
      ],
      [
        'ecf_access_of_person',
        `SELECT project_ID FROM ecf_ProjectAccessOverrides WHERE person IN ('a@example.com')`,
      ],
      [
        'ecf_pull_requests_by_number',
        `SELECT run_ID FROM ecf_RunPullRequests WHERE repository = 'a/b' AND number = 1`,
      ],
    ];
    for (const [index, query] of readings) {
      expect(await plan(query), index).toContain(index);
    }
  });
});

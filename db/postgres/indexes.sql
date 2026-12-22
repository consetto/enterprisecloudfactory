-- Indexes for what the backend asks regularly and for what its pages ask by run or project.
--
-- The data model defines none, and PostgreSQL has an index only for the key of a table and
-- for what is unique: not for the run a row belongs to, and not for a state. The readings
-- below run every 20 to 60 seconds on tables that only grow. For the states that are open, the
-- index holds the open rows only, so it stays small however many runs have ended.
--
-- Every statement can run again: a deployment brings them all, each time.

-- The sweep, every 30 seconds: the step executions that are not ended.
CREATE INDEX IF NOT EXISTS ecf_steps_open
  ON ecf_StepExecutions (state)
  WHERE state IN ('pending', 'running', 'waiting');
-- next
-- The steps of a run: its page, the result of a job, the lists of runs.
CREATE INDEX IF NOT EXISTS ecf_steps_of_run
  ON ecf_StepExecutions (run_ID, stage, round, step, attempt);
-- next
-- The stage of a run and its round: every event of a run writes to it.
CREATE INDEX IF NOT EXISTS ecf_stages_of_run
  ON ecf_StageInstances (run_ID, stage, round);
-- next
-- The sweep: the gates that wait for a decision and have a time limit.
CREATE INDEX IF NOT EXISTS ecf_stages_waiting
  ON ecf_StageInstances (gateDueAt)
  WHERE state = 'awaiting-decision' AND overdueAt IS NULL;
-- next
-- Every minute: the changes read from Cloud ALM that are not handled yet.
CREATE INDEX IF NOT EXISTS ecf_transitions_open
  ON ecf_WorkItemTransitions (detectedAt)
  WHERE handledAt IS NULL;
-- next
CREATE INDEX IF NOT EXISTS ecf_transitions_of_work_item
  ON ecf_WorkItemTransitions (workItem);
-- next
-- Every reading of Cloud ALM: what ECF wrote itself and expects to read back.
CREATE INDEX IF NOT EXISTS ecf_expected_writes_open
  ON ecf_ExpectedWrites (kind, workItem)
  WHERE metAt IS NULL;
-- next
-- The runs of a work item, and of a project.
CREATE INDEX IF NOT EXISTS ecf_runs_of_work_item
  ON ecf_Runs (kind, workItem);
-- next
CREATE INDEX IF NOT EXISTS ecf_runs_of_project
  ON ecf_Runs (project_ID, status);
-- next
-- Every 20 seconds: the jobs of the pipeline that are not read to their end.
CREATE INDEX IF NOT EXISTS ecf_jobs_open
  ON ecf_RunnerJobs (state)
  WHERE state IN ('started', 'taking');
-- next
CREATE INDEX IF NOT EXISTS ecf_jobs_of_run
  ON ecf_RunnerJobs (run_ID);
-- next
-- What belongs to a run, for its page and for what it has cost.
CREATE INDEX IF NOT EXISTS ecf_artifacts_of_run
  ON ecf_Artifacts (run_ID, kind);
-- next
CREATE INDEX IF NOT EXISTS ecf_decisions_of_run
  ON ecf_Decisions (run_ID);
-- next
CREATE INDEX IF NOT EXISTS ecf_invocations_of_run
  ON ecf_AgentInvocations (run_ID);
-- next
CREATE INDEX IF NOT EXISTS ecf_deployments_of_run
  ON ecf_Deployments (run_ID);
-- next
CREATE INDEX IF NOT EXISTS ecf_past_pull_requests_of_run
  ON ecf_RunPullRequestsPast (run_ID);
-- next
-- A delivery of the git provider names a pull request by repository and number.
CREATE INDEX IF NOT EXISTS ecf_pull_requests_by_number
  ON ecf_RunPullRequests (repository, number);
-- next
-- The work items of a project, for the lists of requirements and features.
CREATE INDEX IF NOT EXISTS ecf_work_items_of_project
  ON ecf_WorkItemStates (project_ID, kind);
-- next
-- Asked before every request: the projects a person reaches. The key of both tables starts
-- with the project.
CREATE INDEX IF NOT EXISTS ecf_team_of_person
  ON ecf_ProjectTeamMembers (person);
-- next
CREATE INDEX IF NOT EXISTS ecf_access_of_person
  ON ecf_ProjectAccessOverrides (person);

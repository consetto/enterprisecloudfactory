import cds from '@sap/cds';
import { queuedTask } from '../tasks.ts';
import { runAuditVerification } from './audit-store.ts';

export class AuditService extends cds.ApplicationService {
  override init() {
    this.on('verify', async (req) => {
      const { ID } = await runAuditVerification(req.user.id);
      // Answer with the stored outcome, in the same form in which the service lists outcomes.
      return cds.ql.SELECT.one.from('AuditService.Verifications').where({ ID });
    });
    return super.init();
  }
}

export class AuditTasks extends cds.ApplicationService {
  override init() {
    // Returns nothing: the queue stores what a task returns, and the outcome has its own table.
    this.on(
      'verifyRecord',
      queuedTask('verifyRecord', async () => {
        await runAuditVerification('system');
      }),
    );
    return super.init();
  }
}

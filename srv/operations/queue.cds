using {AdminService} from '../reading/reading-service';
using {cds.outbox.Messages} from '@sap/cds/srv/outbox';

/**
 * The queue behind the scheduled tasks and the step executions, for administrators (architecture,
 * section 7.1: nothing is dropped silently).
 *
 * A message that failed is tried again with growing pauses. After ten attempts, the default of
 * the queue, it is parked: it stays here with the reason and is not tried again. A message whose
 * `status` stays `processing` was taken by an instance that died; the sweep of the run engine
 * makes up for it.
 */
extend service AdminService with {
  @readonly
  entity QueueMessages as
    select from Messages {
      ID,
      timestamp,
      target,
      task,
      attempts,
      lastAttemptTimestamp,
      lastError,
      status
    };
}

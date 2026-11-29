using {ecf} from '../../db/schema';

/**
 * The audit record for auditors: read it, and have it verified.
 * Nothing here writes an audit event; events are written by the modules that act.
 */
@requires: 'Auditor'
service AuditService {

  @readonly
  entity Events        as projection on ecf.AuditEvents;

  @readonly
  entity Verifications as projection on ecf.AuditVerifications;

  /** Verifies the whole record now and returns the stored outcome. */
  action verify() returns Verifications;
}

/**
 * Work the system does on the audit record by itself. Not reachable over HTTP.
 */
@protocol: 'none'
service AuditTasks {
  /** The scheduled verification of the record. */
  event verifyRecord {}
}

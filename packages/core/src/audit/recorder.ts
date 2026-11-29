import type { AuditEvent, AuditEventInput } from './chain.ts';

/**
 * What a module says when it records something. The time is missing on purpose: the recorder sets
 * it, so that no caller can date an event.
 */
export type AuditEntry = Omit<AuditEventInput, 'time'>;

/**
 * The port through which the core domain writes the audit record.
 *
 * An implementation appends the event in the transaction of the change it describes, so that the
 * change and its record are stored together or not at all.
 */
export interface AuditRecorder {
  record(entry: AuditEntry): Promise<AuditEvent>;
}

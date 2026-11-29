namespace ecf;

/**
 * The audit record (requirements GOV-05, architecture AD-15).
 *
 * Rows are written only by the audit module, which computes sequence and hashes with the core
 * domain. On PostgreSQL a trigger refuses every update, delete and truncate of this table
 * (db/postgres/audit-protection.sql). The trigger is a second line of defence; the chain is what
 * proves that the record is intact.
 */
entity AuditEvents {
  key sequence     : Int64;
      time         : Timestamp   not null;
      actorKind    : String(10)  not null;
      actorId      : String(255) not null;
      action       : String(100) not null;
      subjectType  : String(60)  not null;
      subjectId    : String(255) not null;
      /** Canonical JSON of the event's details. */
      details      : LargeString not null;
      previousHash : String(64)  not null;
      hash         : String(64)  not null;
}

/**
 * One row that a transaction locks before it appends to the audit record, so that two appends
 * never read the same predecessor. The row carries no information: the predecessor is always read
 * from AuditEvents itself.
 */
entity AuditChainLock {
  key ID : Integer;
}

/** The outcome of each verification of the audit record. */
entity AuditVerifications {
  key ID           : UUID;
      startedAt    : Timestamp  not null;
      finishedAt   : Timestamp  not null;
      /** Who asked for it: a person, or the system for the scheduled verification. */
      requestedBy  : String(255) not null;
      intact       : Boolean    not null;
      /** Number of events that verified. */
      verified     : Int64      not null;
      /** The newest event of the verified record; empty for an empty record. */
      headSequence : Int64;
      headHash     : String(64);
      /** Where and why the chain breaks; empty when it is intact. */
      brokenAt     : Int64;
      reason       : String(40);
}

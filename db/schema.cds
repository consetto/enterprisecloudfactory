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

/**
 * A Cloud ALM project connected to this installation. Only work items of connected projects are
 * read and stored.
 */
entity Projects {
      /** The id of the project in Cloud ALM. */
  key ID          : String(36);
      name        : String(255) not null;
      /** Whether its work items are read at intervals. A disconnected project keeps its history. */
      active      : Boolean     not null default true;
      connectedAt : Timestamp   not null;
      /** The person who connected it. */
      connectedBy : String(255) not null;
}

/**
 * How far the reading of one kind of work item of one project has come (requirement CALM-02).
 * The row is also what a read locks while it stores its result, so that two reads of the same
 * work items never store over each other.
 */
entity ReadCursors {
  key project             : Association to Projects;
      /** `task` or `feature`. */
  key kind                : String(10);
      /** Change time of the newest work item seen, as Cloud ALM wrote it. Empty before the first read. */
      changedUpTo         : String(40);
      /** When all work items were first stored. Until then nothing counts as a transition. */
      baselineAt          : Timestamp;
      /** Counts the reads that stored a result. A read that finds another number than it started with gives way. */
      revision            : Integer     not null default 0;
      lastAttemptAt       : Timestamp;
      lastSuccessAt       : Timestamp;
      consecutiveFailures : Integer     not null default 0;
      /** Why the last attempt failed; empty after a success. No work item text. */
      lastError           : String(500);
}

/** The last state read of every watched work item (requirement CALM-03). */
entity WorkItemStates {
      /** `task` or `feature`. */
  key kind        : String(10);
      /** The key of the work item in Cloud ALM. */
  key ID          : String(36);
      project     : Association to Projects not null;
      /** The type within the kind, for example `CALMREQU`. */
      type        : String(20)  not null;
      displayId   : String(40)  not null;
      /** Change time as Cloud ALM wrote it. */
      changedAt   : String(40)  not null;
      /** Canonical JSON of the watched fields, in the names of ECF. Holds the id of the assignee, which is personal data. */
      fields      : LargeString not null;
      /** Fingerprint of type, display id and fields. */
      hash        : String(64)  not null;
      firstSeenAt : Timestamp   not null;
      lastSeenAt  : Timestamp   not null;
}

/**
 * Every change of a watched field that a read found. Rows are only added. The transitions of one
 * work item are in the order of `detectedAt`, because reads of the same work items never overlap.
 * This is what triggers of process templates are matched against.
 */
entity WorkItemTransitions {
  key ID         : UUID;
      kind       : String(10)  not null;
      workItem   : String(36)  not null;
      project    : Association to Projects not null;
      /** ECF's name of the field, or `$appeared` for a work item seen for the first time. */
      field      : String(60)  not null;
      /** JSON of the value before and after. */
      fromValue  : LargeString not null;
      toValue    : LargeString not null;
      /** `ecf` when ECF reads back what it wrote itself, otherwise `external` (CALM-08). */
      origin     : String(10)  not null;
      /** Change time of the work item when the transition was found, as Cloud ALM wrote it. */
      changedAt  : String(40)  not null;
      detectedAt : Timestamp   not null;
}

/**
 * What ECF wrote to a work item and expects to read back. A transition to exactly this value of
 * this field is ECF's own and starts nothing (requirement CALM-08).
 */
entity ExpectedWrites {
  key ID        : UUID;
      kind      : String(10)  not null;
      workItem  : String(36)  not null;
      field     : String(60)  not null;
      /** JSON of the value written. */
      value     : LargeString not null;
      writtenAt : Timestamp   not null;
      /** After this time the expectation no longer explains a transition. */
      expiresAt : Timestamp   not null;
      /** When a read met the expectation; empty while it is open. */
      metAt     : Timestamp;
}

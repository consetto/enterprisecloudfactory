namespace ecf;

/**
 * The audit record (requirements GOV-05, architecture AD-15).
 *
 * Rows are written only through the audit module of the core domain, which computes `sequence`,
 * `previousHash` and `hash`. They are never updated or deleted: the database role of the
 * application gets no such right on this table, and a scheduled task verifies the chain.
 */
entity AuditEvents {
  key sequence     : Int64;
      time         : Timestamp   not null;
      /** person, agent or system */
      actorKind    : String(10)  not null;
      actorId      : String(255) not null;
      /** A stable verb in dotted form, for example gate.decided */
      action       : String(100) not null;
      subjectType  : String(60)  not null;
      subjectId    : String(255) not null;
      /** Canonical JSON, exactly as it was hashed */
      details      : LargeString not null;
      previousHash : String(64)  not null;
      hash         : String(64)  not null;
}

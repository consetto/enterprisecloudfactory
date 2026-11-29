-- Protection of the audit record in PostgreSQL (requirements GOV-05, architecture AD-15).
--
-- Applied by db/deploy.ts after every schema deployment. Every statement can be repeated.
-- Statements are separated by a line that contains only "-- next".
--
-- What this enforces in the database, independent of the application:
--   1. An audit event cannot be updated or deleted, and the table cannot be truncated.
--   2. A new audit event must continue the chain: its sequence follows the newest event, and its
--      previous hash is the hash of that event.
--
-- What it cannot enforce: the owner of the table can drop these triggers. The hash chain and its
-- regular verification detect changes made that way.

CREATE OR REPLACE FUNCTION ecf_audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ecf: the audit record is append-only, % refused', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- next

CREATE OR REPLACE FUNCTION ecf_audit_events_continue_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  head_sequence bigint;
  head_hash     varchar(64);
BEGIN
  SELECT sequence, hash INTO head_sequence, head_hash
    FROM ecf_AuditEvents ORDER BY sequence DESC LIMIT 1;
  IF NOT FOUND THEN
    head_sequence := 0;
    head_hash := repeat('0', 64);
  END IF;
  IF NEW.sequence IS DISTINCT FROM head_sequence + 1
     OR NEW.previousHash IS DISTINCT FROM head_hash THEN
    RAISE EXCEPTION 'ecf: audit event % does not continue the chain after event %',
      NEW.sequence, head_sequence
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- next

DROP TRIGGER IF EXISTS ecf_audit_events_no_change ON ecf_AuditEvents;

-- next

CREATE TRIGGER ecf_audit_events_no_change
  BEFORE UPDATE OR DELETE ON ecf_AuditEvents
  FOR EACH ROW EXECUTE FUNCTION ecf_audit_events_append_only();

-- next

DROP TRIGGER IF EXISTS ecf_audit_events_no_truncate ON ecf_AuditEvents;

-- next

CREATE TRIGGER ecf_audit_events_no_truncate
  BEFORE TRUNCATE ON ecf_AuditEvents
  FOR EACH STATEMENT EXECUTE FUNCTION ecf_audit_events_append_only();

-- next

DROP TRIGGER IF EXISTS ecf_audit_events_chain ON ecf_AuditEvents;

-- next

CREATE TRIGGER ecf_audit_events_chain
  BEFORE INSERT ON ecf_AuditEvents
  FOR EACH ROW EXECUTE FUNCTION ecf_audit_events_continue_chain();

-- next

-- The row every append locks first, so that two appends never read the same predecessor.
INSERT INTO ecf_AuditChainLock (ID) VALUES (1) ON CONFLICT (ID) DO NOTHING;

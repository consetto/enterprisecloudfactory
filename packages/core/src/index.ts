export { isRole, ROLE_NAMES, ROLES, type Role } from './access/roles.ts';
export {
  type AuditActor,
  type AuditEvent,
  type AuditEventInput,
  type AuditSubject,
  appendEvent,
  type ChainBreak,
  type ChainHead,
  type ChainVerification,
  canonicalJson,
  GENESIS_HASH,
  hashEvent,
  type JsonValue,
  verifyChain,
} from './audit/chain.ts';
export type { AuditEntry, AuditRecorder } from './audit/recorder.ts';

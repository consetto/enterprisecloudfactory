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
export type { ChangedWorkItems, WorkItemPort, WorkItemProject } from './workitems/port.ts';
export {
  compareTimestamps,
  isTimestamp,
  laterTimestamp,
  timestampBefore,
} from './workitems/timestamp.ts';
export {
  APPEARED,
  type AttributedTransition,
  attributeTransitions,
  detectTransitions,
  type ExpectedWrite,
  type Transition,
  type TransitionOrigin,
} from './workitems/transitions.ts';
export {
  type FieldValue,
  normaliseFields,
  sameValue,
  stateHash,
  WORK_ITEM_KINDS,
  type WorkItem,
  type WorkItemFields,
  type WorkItemKind,
  type WorkItemRef,
} from './workitems/work-item.ts';

/**
 * A finding of a check, in the one form all checks of ECF report in (requirement COD-05):
 * abaplint, unit tests without a system, the deployment and the checks of an SAP system.
 */
import type { Severity } from '../templates/model.ts';

export interface Finding {
  readonly severity: Severity;
  /** The check that found it: `abaplint`, `unit-tests`, `syntax`, `atc`, `deployment`, `transport`. */
  readonly check: string;
  /** The rule of the check that was broken, where the check has rules. */
  readonly rule?: string;
  /** The development object, as `TYPE NAME`; nothing where the finding has none. */
  readonly object: string | null;
  /** The file in the repository and the line, where the finding has a place there. */
  readonly path: string | null;
  readonly line: number | null;
  readonly message: string;
}

/** How a check counts at the gate of its stage (COD-08). */
export type CheckOutcome = 'passed' | 'blocked' | 'incomplete';

/**
 * What findings mean for the stage.
 *
 * @param blocking The severities that stop the stage.
 * @param complete Whether every check ran. A check that did not run is never read as passed.
 */
export function outcomeOfFindings(
  findings: readonly Finding[],
  blocking: readonly Severity[],
  complete: boolean,
): CheckOutcome {
  if (findings.some((finding) => blocking.includes(finding.severity))) return 'blocked';
  return complete ? 'passed' : 'incomplete';
}

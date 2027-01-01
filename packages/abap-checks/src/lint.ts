/**
 * abaplint on the files of one revision (requirements TEC-01, COD-05).
 *
 * abaplint parses ABAP and checks it against rules. It executes nothing of what it reads, so it
 * can run where ECF runs; the caller still gives it a thread of its own and a time limit,
 * because what it reads is written by anyone.
 */
import { Config, Severity as LintSeverity, MemoryFile, Registry } from '@abaplint/core';
import { DEFAULT_ABAPLINT_CONFIG } from './default-config.ts';

export type Severity = 'error' | 'warning' | 'info';

export interface LintFinding {
  /** The file as the repository names it. */
  readonly path: string;
  readonly line: number;
  /** The rule of abaplint, such as `check_syntax`. */
  readonly rule: string;
  readonly severity: Severity;
  readonly message: string;
}

export interface LintResult {
  /** Whether abaplint ran. When it did not, `reason` says why, and there are no findings. */
  readonly ran: boolean;
  readonly reason: string | null;
  readonly findings: readonly LintFinding[];
  /** How many files it read. */
  readonly files: number;
  /** The version of abaplint. */
  readonly version: string;
  /** Whether the repository's own configuration was used, or the one delivered with ECF. */
  readonly configuration: 'repository' | 'default';
}

const SEVERITIES: Readonly<Record<string, Severity>> = {
  [LintSeverity.Error]: 'error',
  [LintSeverity.Warning]: 'warning',
  [LintSeverity.Info]: 'info',
};

/**
 * What abaplint says, as an error, about a file of a type it does not know, such as a scalar
 * function. It looked at nothing, so nothing is wrong with the file; that it was not checked is
 * said as information.
 */
const UNKNOWN_TYPE = /^Unknown object type\b/;

/**
 * @param input.files The text files of the revision that belong to the ABAP repository, by path.
 * @param input.config The text of the repository's `abaplint.json`, when it has one.
 */
export function lintAbap(input: {
  readonly files: ReadonlyMap<string, string>;
  readonly config?: string | null;
}): LintResult {
  const version = Registry.abaplintVersion();
  const configuration = input.config ? 'repository' : 'default';
  const none = (reason: string): LintResult => ({
    ran: false,
    reason,
    findings: [],
    files: input.files.size,
    version,
    configuration,
  });

  let config: Config;
  try {
    config = new Config(input.config || DEFAULT_ABAPLINT_CONFIG);
    // Reading the rules shows a configuration that names none of them, or names them wrongly.
    config.getEnabledRules();
  } catch (error) {
    return none(
      `The abaplint configuration cannot be read: ${(error as Error).message.slice(0, 300)}`,
    );
  }

  try {
    const registry = new Registry(config);
    for (const [path, text] of input.files) registry.addFile(new MemoryFile(path, text));
    registry.parse();
    const findings = registry.findIssues().map((issue): LintFinding => {
      const unknown = issue.getKey() === 'parser_error' && UNKNOWN_TYPE.test(issue.getMessage());
      return {
        path: issue.getFilename(),
        line: issue.getStart().getRow(),
        rule: issue.getKey(),
        severity: unknown ? 'info' : (SEVERITIES[issue.getSeverity()] ?? 'error'),
        message: unknown
          ? 'abaplint does not know this type of object and did not check it.'
          : issue.getMessage(),
      };
    });
    findings.sort(
      (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule),
    );
    return { ran: true, reason: null, findings, files: input.files.size, version, configuration };
  } catch (error) {
    return none(`abaplint failed on this revision: ${(error as Error).message.slice(0, 300)}`);
  }
}

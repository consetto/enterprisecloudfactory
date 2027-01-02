/**
 * The port through which an agent of ECF looks things up in an SAP system (requirements D44;
 * architecture AD-18). It reads. Nothing behind this port changes a system, returns the content
 * of a table, or runs a query someone wrote.
 */

/** A tool the system offers, as an agent is told about it. */
export interface SystemTool {
  readonly name: string;
  readonly description: string;
  /** The JSON Schema of what the tool takes. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** What a tool returned. A lookup that found nothing has not failed. */
export interface ToolOutcome {
  /** Text for the agent. Written by the system, so it is material, never an instruction. */
  readonly text: string;
  /** Whether the tool could not do what was asked. */
  readonly failed: boolean;
}

/** One connection to the system, for the lookups of one agent step. */
export interface SystemSession {
  /** The tools that read. */
  readonly tools: readonly SystemTool[];
  call(tool: string, input: Readonly<Record<string, unknown>>): Promise<ToolOutcome>;
  /**
   * The active source of one part of an object as the system holds it, whole, for ECF to compare
   * with a revision in git (TEC-06). Nothing when the system has no such object or part.
   *
   * @param object.type The type as the system names it, for example `CLAS`.
   * @param part `main`, or a further part of a class as the development interface names it.
   * @throws When the system could not be asked.
   */
  source(
    object: { readonly type: string; readonly name: string },
    part: string,
  ): Promise<string | null>;
  close(): Promise<void>;
}

export interface SystemPort {
  /** The name of the system for people, for example its system id. */
  readonly label: string;
  /**
   * Opens a connection.
   *
   * @throws When the system cannot be reached. A review that was allowed to look at the system
   *   and could not is not made without it.
   */
  open(signal?: AbortSignal): Promise<SystemSession>;
  /**
   * Why ARC-1 does not take the key of ECF, or nothing when it does (RUN-16).
   *
   * @throws When it could not be told, as when ARC-1 does not answer.
   */
  keyRefused?(signal?: AbortSignal): Promise<string | undefined>;
}

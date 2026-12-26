/**
 * Whether what an executor returned is a result of the step it ran (requirement AI-02: an invalid
 * result is a failed step).
 */
import { RESULT_DEFINITIONS, type ResultDefinition, type Step } from '../templates/model.ts';
import type { StepResult } from './engine.ts';

/**
 * @param results Result definitions that executors bring, beside those of the core.
 * @returns What is wrong with the result, or nothing when it is one.
 */
export function resultProblem(
  step: Step,
  result: StepResult,
  results: Readonly<Record<string, ResultDefinition>> = {},
): string | undefined {
  if (result.outcome === 'failed') return undefined;
  const outputs = result.outputs ?? {};
  for (const [name, value] of Object.entries(outputs)) {
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      return `The result "${name}" is not a text, a number or yes or no.`;
    }
  }

  const definition =
    step.type === 'agent' ? { ...RESULT_DEFINITIONS, ...results }[step.result] : undefined;
  if (step.type === 'agent' && !definition) {
    return `No result definition is called "${step.result}".`;
  }
  // A step that checks says how its checks went. Silence is never read as passed (COD-08).
  const checks = step.type === 'check' || definition?.checks === true;
  if (checks && result.checks === undefined) {
    return 'The result does not say whether its checks passed.';
  }
  // And only such a step says it: checks that did not pass stop the stage, whoever reports them.
  if (!checks && result.checks !== undefined) {
    return 'The result says how checks went, and the step runs none.';
  }
  if (step.type !== 'agent' || !definition) return undefined;

  for (const [name, expected] of Object.entries(definition.outputs)) {
    const value = outputs[name];
    if (value === undefined) return `The result "${name}" is missing.`;
    if (expected.type === 'enum') {
      if (typeof value !== 'string' || !expected.values.includes(value)) {
        return `The result "${name}" is "${value}", which is none of its possible values.`;
      }
    } else if (typeof value !== expected.type) {
      return `The result "${name}" is not a ${expected.type}.`;
    }
  }
  const unknown = Object.keys(outputs).find((name) => !Object.hasOwn(definition.outputs, name));
  if (unknown !== undefined) return `The result "${unknown}" is not part of "${step.result}".`;
  return undefined;
}

/**
 * Whether a change took over what was done to an object in the system (requirements TEC-06,
 * D48). The code review asks it to judge a difference, and the deployment asks it before it
 * writes over a version it did not expect: both have to answer alike.
 */

/**
 * Whether a text holds everything the system changed against the revision the branch started
 * from: every line the system added is in it as often, and every line the system removed is
 * gone from it as often. Then deploying the text loses nothing of what was done in the system.
 * Lines are compared without the blanks around them; where they stand is not compared.
 */
export function containsChangesOf(base: string, system: string, text: string): boolean {
  const count = (source: string) => {
    const lines = new Map<string, number>();
    for (const line of source.split('\n')) {
      const key = line.trim();
      if (key !== '') lines.set(key, (lines.get(key) ?? 0) + 1);
    }
    return lines;
  };
  const before = count(base);
  const there = count(system);
  const now = count(text);
  for (const line of new Set([...before.keys(), ...there.keys()])) {
    const inSystem = (there.get(line) ?? 0) - (before.get(line) ?? 0);
    const inText = (now.get(line) ?? 0) - (before.get(line) ?? 0);
    if (inSystem > 0 && inText < inSystem) return false;
    if (inSystem < 0 && inText > inSystem) return false;
  }
  return true;
}

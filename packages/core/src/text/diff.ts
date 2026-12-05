/**
 * The difference between two texts by line, as a reviewer reads it (requirement COD-04).
 *
 * Every line of the result carries its number in the new text, so that a finding can name the
 * line it is about. The difference is the shortest one for texts of ordinary size. For two texts
 * that differ in very many lines it falls back to "all of the old, then all of the new" for the
 * part between what they have in common at the start and at the end: still correct, less fine.
 */

export interface DiffLine {
  readonly kind: 'same' | 'added' | 'removed';
  readonly text: string;
  /** The number of the line in the old text; nothing for an added line. */
  readonly oldLine: number | null;
  /** The number of the line in the new text; nothing for a removed line. */
  readonly newLine: number | null;
}

/** Above this many cells the table of the comparison is not built. */
const MAX_CELLS = 4_000_000;

/** The lines of a text. A line end at the very end adds no line. */
export function linesOf(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** The middle part: the longest common subsequence, by table. */
function middle(before: readonly string[], after: readonly string[]): ('same' | 'old' | 'new')[] {
  const n = before.length;
  const m = after.length;
  if (n === 0) return after.map(() => 'new');
  if (m === 0) return before.map(() => 'old');
  if (n * m > MAX_CELLS)
    return [...before.map(() => 'old' as const), ...after.map(() => 'new' as const)];

  // length[i][j]: the longest common subsequence of before[i..] and after[j..].
  const width = m + 1;
  const length = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      length[i * width + j] =
        before[i] === after[j]
          ? (length[(i + 1) * width + j + 1] as number) + 1
          : Math.max(length[(i + 1) * width + j] as number, length[i * width + j + 1] as number);
    }
  }
  const steps: ('same' | 'old' | 'new')[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      steps.push('same');
      i += 1;
      j += 1;
    } else if ((length[(i + 1) * width + j] as number) >= (length[i * width + j + 1] as number)) {
      steps.push('old');
      i += 1;
    } else {
      steps.push('new');
      j += 1;
    }
  }
  for (; i < n; i += 1) steps.push('old');
  for (; j < m; j += 1) steps.push('new');
  return steps;
}

/** Every line of both texts, in order, with what happened to it. */
export function diffLines(before: string, after: string): DiffLine[] {
  const old = linesOf(before);
  const now = linesOf(after);
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
  let end = 0;
  while (
    end < old.length - start &&
    end < now.length - start &&
    old[old.length - 1 - end] === now[now.length - 1 - end]
  ) {
    end += 1;
  }

  const result: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  const same = (text: string) => {
    oldLine += 1;
    newLine += 1;
    result.push({ kind: 'same', text, oldLine, newLine });
  };
  for (let index = 0; index < start; index += 1) same(old[index] as string);
  const steps = middle(old.slice(start, old.length - end), now.slice(start, now.length - end));
  for (const step of steps) {
    if (step === 'same') same(old[oldLine] as string);
    else if (step === 'old') {
      oldLine += 1;
      result.push({ kind: 'removed', text: old[oldLine - 1] as string, oldLine, newLine: null });
    } else {
      newLine += 1;
      result.push({ kind: 'added', text: now[newLine - 1] as string, oldLine: null, newLine });
    }
  }
  for (let index = old.length - end; index < old.length; index += 1) same(old[index] as string);
  return result;
}

/** How many lines a difference adds and removes. */
export function diffSize(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === 'added') added += 1;
    else if (line.kind === 'removed') removed += 1;
  }
  return { added, removed };
}

/**
 * A text with the number of each line in front, as an agent is shown source.
 *
 * @param from The number of the first line shown.
 */
export function numbered(lines: readonly string[], from = 1): string {
  const width = String(from + lines.length - 1).length;
  return lines.map((line, index) => `${String(from + index).padStart(width)}  ${line}`).join('\n');
}

/**
 * The difference as text: the changed lines with some unchanged lines around them. Each line
 * starts with its number in the new text; a removed line has none and is marked with `-`, an
 * added one with `+`.
 *
 * @param context How many unchanged lines are shown before and after a change.
 * @returns Nothing when the texts do not differ.
 */
export function renderDiff(lines: readonly DiffLine[], context = 3): string {
  const shown = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.kind === 'same') return;
    const from = Math.max(0, index - context);
    const to = Math.min(lines.length - 1, index + context);
    for (let each = from; each <= to; each += 1) shown[each] = true;
  });
  const last = lines.findLast((line) => line.newLine !== null)?.newLine ?? 1;
  const width = String(last).length;
  const out: string[] = [];
  let open = false;
  lines.forEach((line, index) => {
    if (!shown[index]) {
      open = false;
      return;
    }
    if (!open) {
      if (out.length > 0) out.push('...');
      open = true;
    }
    const number = line.newLine === null ? '' : String(line.newLine);
    const mark = line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' ';
    out.push(`${number.padStart(width)} ${mark} ${line.text}`.trimEnd());
  });
  return out.join('\n');
}

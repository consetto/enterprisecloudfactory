/**
 * A cell of a file of comma-separated values. A program for tables takes a cell that starts
 * like a formula for one and works it out; such a cell gets an apostrophe before it, which
 * those programs read as "this is text".
 */
export default function csvCell(value: unknown): string {
  const text = String(value ?? '');
  const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${guarded.replaceAll('"', '""')}"`;
}

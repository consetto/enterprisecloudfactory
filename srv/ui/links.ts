/** Addresses into the UI that ECF writes where people read its results (UI-17). */
import { plainPath } from '@ecf/core';

/**
 * The place of a finding as Markdown: the file and the line, as a link to that line in the diff
 * view of the run where the address of the run is known.
 */
export function placeOfFinding(
  runUrl: string | null | undefined,
  path: string,
  line: number | null,
): string {
  const place = `\`${plainPath(path)}${line === null ? '' : `:${line}`}\``;
  if (!runUrl) return place;
  const query = `path=${encodeURIComponent(path)}${line === null ? '' : `&line=${line}`}`;
  return `[${place}](${runUrl}?${query})`;
}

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

/**
 * The links of a work item a page may show as links: those of the web. Cloud ALM keeps what a
 * person typed as an address, and an address like `javascript:` would act in the page when it
 * is followed.
 */
export function webLinks(
  links: readonly { name: string; url: string }[] | undefined,
): { name: string; url: string }[] {
  return (links ?? [])
    .filter((link) => /^https?:\/\//i.test(link.url.trim()))
    .map((link) => ({ name: link.name, url: link.url.trim() }));
}

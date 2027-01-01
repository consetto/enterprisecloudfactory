/**
 * Knowledge transfer documents in the form ARC-1 reads and writes them: Markdown, where a heading
 * `## <node>` begins the text of a node, and the text stands alone where the documented object has
 * no other node. Below the text ARC-1 lists the nodes there are.
 *
 * A line of a text that could be taken for such a heading is given with a `\` before it. What can
 * be taken for one depends on the nodes, so ECF applies ARC-1's own rule (1.11.0).
 */
import type { DocumentSection } from '@ecf/abapgit';

/** What ARC-1 puts between the text and the list of the nodes. */
const MARKER = '<!-- arc1:ktd-meta — read-only context below; SAPWrite ignores it -->';

const HEADING = /^##[ \t]+(.*)$/;

/** The nodes of a document, for telling a heading that names one from a heading of the text. */
export interface DocumentNodes {
  /** The node of the documented object itself. */
  readonly root: string;
  /** In capital letters, as all below. */
  readonly ids: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
  /** Such as `ZTRAVEL` of the node `ZTRAVEL.Cancel`. */
  readonly qualifiers: ReadonlySet<string>;
  /** Such as `/ACME/`, or empty. */
  readonly namespace: string;
}

function nodesOf(name: string, list: readonly string[]): DocumentNodes {
  const ids = new Set<string>();
  const names = new Set<string>();
  const qualifiers = new Set<string>();
  let root = name;
  let base = '';
  const add = (id: string) => {
    ids.add(id.toUpperCase());
    const node = (id.split(';name=')[1] ?? id).toUpperCase();
    names.add(node);
    const dot = node.lastIndexOf('.');
    if (dot > 0) qualifiers.add(node.slice(0, dot));
  };
  for (const line of list) {
    const [, label = '', value = ''] =
      /^(root|base|[A-Z0-9]+\/[A-Z0-9]+ \(\d+\)): (.*)$/.exec(line) ?? [];
    if (label === 'root') {
      if (ids.size === 0) root = value;
      add(value);
    } else if (label === 'base') base = value;
    else if (label !== '') {
      const type = label.split(' ')[0];
      for (const node of value.split(', ')) {
        add(node.includes('#type=') ? node : `${base}#type=${type};name=${node}`);
      }
    }
  }
  if (ids.size === 0) add(root);
  return {
    root,
    ids,
    names,
    qualifiers,
    namespace: /^\/[^/]+\//.exec(name.toUpperCase())?.[0] ?? '',
  };
}

/** Whether ARC-1 takes a heading for one that begins a node, or for a mistaken one. */
function couldNameNode(heading: string, nodes: DocumentNodes): boolean {
  const key = heading.trim().toUpperCase();
  return (
    nodes.ids.has(key) ||
    nodes.names.has(key) ||
    key.startsWith('/SAP/BC/ADT/') ||
    key.includes('#TYPE=') ||
    key.endsWith('(EMPTY)') ||
    (nodes.namespace !== '' && key.startsWith(nodes.namespace)) ||
    [...nodes.qualifiers].some((qualifier) => key.startsWith(`${qualifier}.`))
  );
}

/** Whether a line of a text is one that is given with a `\` before it. */
function isEscaped(line: string, nodes: DocumentNodes): boolean {
  const bare = line.replace(/^\\+/, '');
  if (bare === MARKER) return true;
  const heading = HEADING.exec(bare)?.[1];
  return heading !== undefined && couldNameNode(heading, nodes);
}

/** Reads the texts of the nodes from what ARC-1 gives, and the nodes there are. */
export function readDocument(
  name: string,
  answer: string,
): { nodes: DocumentNodes; sections: DocumentSection[] } {
  const lines = answer.replace(/\r\n?/g, '\n').split('\n');
  const end = lines.lastIndexOf(MARKER);
  const nodes = nodesOf(name, end < 0 ? [] : lines.slice(end + 1));
  const sections: { node: string; lines: string[] }[] = [];
  for (const line of end < 0 ? lines : lines.slice(0, end)) {
    const heading = HEADING.exec(line)?.[1]?.trim();
    // A node is named by its whole address here, which may hold a name in its encoded form.
    if (heading !== undefined && couldNameNode(heading, nodes)) {
      sections.push({ node: heading, lines: [] });
      continue;
    }
    if (sections.length === 0) sections.push({ node: nodes.root, lines: [] });
    sections
      .at(-1)
      ?.lines.push(line.startsWith('\\') && isEscaped(line, nodes) ? line.slice(1) : line);
  }
  return {
    nodes,
    sections: sections
      .map((section) => ({ node: section.node, text: section.lines.join('\n').trim() }))
      .filter((section) => section.text !== ''),
  };
}

/**
 * The document as ARC-1 takes it.
 *
 * @param emptied Nodes that have a text in the system and none in the files.
 */
export function writeDocument(
  sections: readonly DocumentSection[],
  nodes: DocumentNodes,
  emptied: readonly string[] = [],
): string {
  const [only] = sections;
  if (
    only?.node.toUpperCase() === nodes.root.toUpperCase() &&
    sections.length === 1 &&
    emptied.length === 0 &&
    !only.text.split('\n').some((line) => isEscaped(line, nodes))
  ) {
    // ARC-1 would take the one heading for a title that someone wants to be seen.
    return `${only.text}\n`;
  }
  return [...sections, ...emptied.map((node) => ({ node, text: '' }))]
    .map(({ node, text }) => {
      const body = text
        .split('\n')
        .map((line) => (isEscaped(line, nodes) ? `\\${line}` : line))
        .join('\n');
      return `## ${node}\n\n${body}\n`;
    })
    .join('\n');
}

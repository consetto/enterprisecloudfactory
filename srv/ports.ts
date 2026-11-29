/**
 * The outbound ports of the backend as they are wired in this process.
 *
 * Start-up puts the real adapters here; tests put their own. The registry hangs on the global
 * object and not on this module, because a test and the backend it starts load this file
 * separately and must still see the same ports.
 */
import type { WorkItemPort } from '@ecf/core';

interface Ports {
  workItems?: WorkItemPort;
}

const KEY = Symbol.for('ecf.ports');
const holder = globalThis as { [KEY]?: Ports };

function ports(): Ports {
  holder[KEY] ??= {};
  return holder[KEY];
}

/** The port to the work item system, or nothing when no connection is configured. */
export function workItemPort(): WorkItemPort | undefined {
  return ports().workItems;
}

export function setWorkItemPort(port: WorkItemPort | undefined): void {
  if (port === undefined) delete ports().workItems;
  else ports().workItems = port;
}

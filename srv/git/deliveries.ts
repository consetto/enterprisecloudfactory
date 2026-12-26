/**
 * The address the git provider delivers its events to (requirements NFR-05, GIT-07).
 *
 * A delivery is taken only with the signature of the provider over the bytes of its body. One
 * that was taken before is not acted on again. What a delivery says is used to know where to
 * look: ECF then reads the pull request itself. The address needs no sign-in, so it limits how
 * much it takes, and how often it takes what the provider signed. What nobody signed is refused
 * and does not count: otherwise anyone could use up what the provider may deliver.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import cds from '@sap/cds';
import { gitProvider } from '../ports.ts';
import { attachNamedPullRequests, readPullRequests } from './pull-requests.ts';

const DELIVERIES = 'ecf.GitDeliveries';
/** A delivery about a pull request is far smaller. */
const MAX_BODY_BYTES = 1024 * 1024;
/** Deliveries of the provider taken per minute by one instance. */
const PER_MINUTE = 300;
/** Refused deliveries written to the log per minute: a flood of them says nothing new. */
const REFUSALS_LOGGED = 10;
/** How long the id of a delivery is kept: the provider sends none again after that long. */
const KEPT_DAYS = 30;
const DAY = 24 * 3_600_000;

const LOG = cds.log('git');

// The count hangs on the global object, like the ports: a test and the backend it starts load
// this file separately and must still see the same count.
const KEY = Symbol.for('ecf.git.deliveries');
const holder = globalThis as {
  [KEY]?: { windowStart: number; taken: number; refused: number; cleanedAt: number };
};
const rate = (now: number) => {
  holder[KEY] ??= { windowStart: 0, taken: 0, refused: 0, cleanedAt: 0 };
  const count = holder[KEY];
  if (now - count.windowStart >= 60_000) {
    count.windowStart = now;
    count.taken = 0;
    count.refused = 0;
  }
  return count;
};

/** Whether one more delivery of the provider may be taken in this minute. */
function withinRate(now: number): boolean {
  const count = rate(now);
  count.taken += 1;
  return count.taken <= PER_MINUTE;
}

/** Whether one more refused delivery is worth a line in the log in this minute. */
function refusalLogged(now: number): boolean {
  const count = rate(now);
  count.refused += 1;
  return count.refused <= REFUSALS_LOGGED;
}

/**
 * Deletes the ids of deliveries that are older than the provider sends one again. Without it
 * the table grows by every delivery for as long as ECF runs.
 *
 * @returns How many were deleted.
 */
export async function forgetOldDeliveries(now: number = Date.now()): Promise<number> {
  const before = new Date(now - KEPT_DAYS * DAY).toISOString();
  return (await cds.tx(() =>
    cds.ql.DELETE.from(DELIVERIES).where({ receivedAt: { '<': before } }),
  )) as unknown as number;
}

/** Once a day for each instance, after a delivery: no job of its own is needed for it. */
async function tidy(now: number): Promise<void> {
  const count = rate(now);
  if (now - count.cleanedAt < DAY) return;
  count.cleanedAt = now;
  try {
    await forgetOldDeliveries(now);
  } catch (error) {
    // The next day tries again; a delivery does not fail for it.
    LOG.warn('deleting old deliveries failed', { error: (error as Error).message });
  }
}

/** For tests: forget how many deliveries were taken. */
export function resetRate(): void {
  delete holder[KEY];
}

/** The body as it was received, or nothing when it is larger than ECF takes. */
function bodyOf(req: IncomingMessage): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function deliveryHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const answer = (status: number, text: string) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(text);
  };
  try {
    const provider = gitProvider();
    if (!provider) return answer(503, 'No connection to a git provider is configured.');
    const body = await bodyOf(req);
    if (!body) return answer(413, 'The delivery is larger than ECF takes.');
    const headers = Object.fromEntries(
      Object.entries(req.headers).map(([name, value]) => [
        name.toLowerCase(),
        Array.isArray(value) ? value[0] : value,
      ]),
    );
    const delivery = provider.delivery(headers, body);
    // Why a delivery is refused is not told to whoever sent it.
    if (!delivery.accepted) {
      if (refusalLogged(Date.now())) LOG.warn('refused a delivery', { reason: delivery.reason });
      return answer(401, 'Refused.');
    }
    // Counted once the provider is known to have sent it: what anyone else sends takes nothing
    // from what the provider may deliver.
    if (!withinRate(Date.now())) return answer(429, 'Too many deliveries.');
    const fresh = await cds.tx(async () => {
      const { SELECT, INSERT } = cds.ql;
      if (await SELECT.one.from(DELIVERIES).where({ ID: delivery.id })) return false;
      await INSERT.into(DELIVERIES).entries({
        ID: delivery.id,
        receivedAt: new Date().toISOString(),
        event: delivery.event.type,
      });
      return true;
    });
    if (!fresh) return answer(200, 'Taken before.');
    answer(202, 'Taken.');
    await tidy(Date.now());
    const { event } = delivery;
    if (event.type === 'pull-request') {
      // After the answer: the provider does not wait for what ECF makes of it.
      await readPullRequests(provider, { repository: event.repository, number: event.number });
      // It may be the one a run of the repository failed for lack of.
      await attachNamedPullRequests(provider, { repository: event.repository });
    }
  } catch (error) {
    LOG.error('taking a delivery failed', { error: (error as Error).message });
    if (!res.headersSent) answer(500, 'Failed.');
  }
}

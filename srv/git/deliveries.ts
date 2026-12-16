/**
 * The address the git provider delivers its events to (requirements NFR-05, GIT-07).
 *
 * A delivery is taken only with the signature of the provider over the bytes of its body. One
 * that was taken before is not acted on again. What a delivery says is used to know where to
 * look: ECF then reads the pull request itself. The address needs no sign-in, so it limits how
 * much it takes and how often.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import cds from '@sap/cds';
import { gitProvider } from '../ports.ts';
import { attachNamedPullRequests, readPullRequests } from './pull-requests.ts';

const DELIVERIES = 'ecf.GitDeliveries';
/** A delivery about a pull request is far smaller. */
const MAX_BODY_BYTES = 1024 * 1024;
/** Deliveries taken per minute by one instance, whoever sends them. */
const PER_MINUTE = 300;

const LOG = cds.log('git');

// The count hangs on the global object, like the ports: a test and the backend it starts load
// this file separately and must still see the same count.
const KEY = Symbol.for('ecf.git.deliveries');
const holder = globalThis as { [KEY]?: { windowStart: number; taken: number } };
const rate = () => {
  holder[KEY] ??= { windowStart: 0, taken: 0 };
  return holder[KEY];
};

/** Whether one more delivery may be taken in this minute. */
function withinRate(now: number): boolean {
  const count = rate();
  if (now - count.windowStart >= 60_000) {
    count.windowStart = now;
    count.taken = 0;
  }
  count.taken += 1;
  return count.taken <= PER_MINUTE;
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
    if (!withinRate(Date.now())) return answer(429, 'Too many deliveries.');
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
      LOG.warn('refused a delivery', { reason: delivery.reason });
      return answer(401, 'Refused.');
    }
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

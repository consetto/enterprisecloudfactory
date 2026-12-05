/**
 * Deliveries of GitHub's webhooks: whether one comes from GitHub, and what it is about
 * (requirements NFR-05, GIT-07).
 *
 * GitHub signs the bytes of the body with the secret the App was given. ECF acts on nothing that
 * does not carry that signature. What a delivery says is used only to know where to look: ECF
 * then reads the pull request itself, so that a delivery never decides anything by its content.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Delivery, GitEvent } from '@ecf/core';

type Json = Readonly<Record<string, unknown>>;

const PULL_REQUEST_ACTIONS: Readonly<Record<string, 'opened' | 'updated'>> = {
  opened: 'opened',
  reopened: 'opened',
  ready_for_review: 'opened',
  synchronize: 'updated',
  edited: 'updated',
  converted_to_draft: 'updated',
};

function eventOf(name: string, payload: Json): GitEvent {
  const repository = (payload.repository as Json | undefined)?.full_name;
  const pull = payload.pull_request as Json | undefined;
  if (typeof repository !== 'string' || typeof pull?.number !== 'number') {
    return { type: 'other', name };
  }
  const about = { type: 'pull-request' as const, repository, number: pull.number };
  if (name === 'pull_request_review') return { ...about, what: 'reviewed' };
  if (name === 'pull_request') {
    const action = String(payload.action ?? '');
    if (action === 'closed') return { ...about, what: pull.merged === true ? 'merged' : 'closed' };
    const what = PULL_REQUEST_ACTIONS[action];
    if (what) return { ...about, what };
  }
  return { type: 'other', name };
}

/**
 * @param secret The secret of the webhook. Without one every delivery is refused.
 * @param headers The headers of the request, with names in lower case.
 * @param body The body exactly as it was received.
 */
export function readDelivery(
  secret: string | undefined,
  headers: Readonly<Record<string, string | undefined>>,
  body: Uint8Array,
): Delivery {
  if (!secret) return { accepted: false, reason: 'No secret for deliveries is configured.' };
  const signature = headers['x-hub-signature-256'] ?? '';
  const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    return { accepted: false, reason: 'The delivery does not carry the signature of GitHub.' };
  }
  const id = headers['x-github-delivery'] ?? '';
  const name = headers['x-github-event'] ?? '';
  if (!/^[\w-]{1,100}$/.test(id) || !/^[a-z_]{1,60}$/.test(name)) {
    return { accepted: false, reason: 'The delivery does not say what it is.' };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return { accepted: false, reason: 'The delivery cannot be read.' };
  }
  if (typeof payload !== 'object' || payload === null) {
    return { accepted: false, reason: 'The delivery cannot be read.' };
  }
  return { accepted: true, id, event: eventOf(name, payload as Json) };
}

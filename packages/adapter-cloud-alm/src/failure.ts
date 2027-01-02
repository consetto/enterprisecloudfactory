/**
 * What a failed request to Cloud ALM means for the people who run the installation: what
 * happened, and what to do about it.
 *
 * The client says why a request failed in fields of its errors: the status, whether the
 * request left at all, how long to wait, and for a refusal which scope is missing. Shown by
 * its message alone, an error reads "HTTP request error: fetch failed", and nobody knows
 * whether to look at the service key, at the region, or to wait.
 */
import { ApiError, AuthError, ConfigError, UnexpectedResponseError } from '@consetto/calm-client';
import type { PortFailure } from '@ecf/core';

const AGAIN = 'ECF asks again at the next interval.';
const KEY =
  'Check the service key of the API service instance of ECF: client id, client secret, tenant and region.';

/** One line, of a length a list can show. */
const line = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 500);

/** Whether Cloud ALM did not take the key of ECF: no sign-in for it, or a sign-in refused. */
export const refusesKey = (error: unknown): boolean =>
  (error instanceof AuthError && /status (?:400|401|403)\b/.test(error.message)) ||
  (error instanceof ApiError && error.status === 401);

/** The failure of a request to Cloud ALM, or nothing for an error that is none of the client. */
export function cloudAlmFailure(error: unknown): PortFailure | undefined {
  if (error instanceof AuthError) {
    // The token was asked for and not given, or the address it is asked at did not answer.
    const refused = /status \d{3}/.test(error.message);
    return {
      text: line(
        refused
          ? `Cloud ALM did not let ECF sign in: ${error.message}. ${KEY}`
          : `ECF could not ask for its sign-in to Cloud ALM: ${error.message}. Check the tenant and the region of the connection, and whether the network lets ECF out.`,
      ),
      general: true,
    };
  }
  if (error instanceof ConfigError) {
    return {
      text: line(`The connection to Cloud ALM is not complete: ${error.message}`),
      general: true,
    };
  }
  if (error instanceof UnexpectedResponseError) {
    return { text: line(`${error.message}.`), general: false };
  }
  if (!(error instanceof ApiError)) return undefined;
  if (error.status === 0) {
    if (error.transport === 'timeout') {
      return { text: line(`Cloud ALM did not answer in time. ${AGAIN}`), general: true };
    }
    if (error.transport === 'cancelled') {
      return { text: line(`The request to Cloud ALM was ended: ${error.message}`), general: true };
    }
    return {
      text: line(
        `Cloud ALM could not be reached: ${error.message}. Check the tenant and the region of the connection, and whether the network lets ECF out.`,
      ),
      general: true,
    };
  }
  if (error.status === 401) {
    return { text: line(`Cloud ALM did not take the sign-in of ECF (401). ${KEY}`), general: true };
  }
  if (error.status === 403) {
    // The client says which scope the API service instance lacks, where it knows.
    return {
      text: line(
        `Cloud ALM refused the request (403): ${error.message}. ${error.hint ?? 'Check what the API service instance of ECF may read.'}`,
      ),
      general: false,
    };
  }
  if (error.status === 429) {
    const wait =
      error.retryAfterSeconds === undefined
        ? ''
        : ` Cloud ALM asked to wait ${error.retryAfterSeconds} seconds.`;
    return {
      text: line(`Cloud ALM takes no more requests for now (429).${wait} ${AGAIN}`),
      general: true,
    };
  }
  if (error.tooLarge) {
    return {
      text: line(`Cloud ALM answered with more than ECF reads in one answer: ${error.message}`),
      general: false,
    };
  }
  if (error.status >= 500) {
    return {
      text: line(
        `Cloud ALM answered with an error of its own (${error.status}): ${error.message}. ${AGAIN}`,
      ),
      // A gateway that does not get through is the same for every project.
      general: [502, 503, 504].includes(error.status),
    };
  }
  return {
    text: line(`Cloud ALM refused the request (${error.status}): ${error.message}`),
    general: false,
  };
}

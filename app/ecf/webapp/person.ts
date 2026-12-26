/**
 * Who is signed in, with their roles and what they chose: read once, for the frame of the page
 * and for every page that shows something only to some roles.
 */
import call, { CallError } from './call';

const SERVICE = '/odata/v4/run/';

export interface Person {
  id?: string;
  roles?: string[];
  theme?: string;
  project?: string | null;
  notifyWaiting?: boolean;
  notifyFailed?: boolean;
  notifyDue?: boolean;
  /** The address that ends the session, where the installation has one. */
  signOut?: string | null;
}

/** The person, or why ECF does not say who it is. */
export type Asked =
  | { person: Person }
  /** The person is signed in and has no role of ECF. */
  | { problem: 'no-role' }
  /** The backend did not answer, or failed. */
  | { problem: 'no-answer' };

let asked: Promise<Asked> | undefined;

async function ask(): Promise<Asked> {
  try {
    return { person: await call.read<Person>(`${SERVICE}me()`) };
  } catch (error) {
    return {
      problem: error instanceof CallError && error.status === 403 ? 'no-role' : 'no-answer',
    };
  }
}

/** Who is signed in. Asked of the backend once; an answer that failed is asked again. */
function read(): Promise<Asked> {
  if (!asked) {
    const now = ask();
    asked = now;
    void now.then((answer) => {
      if ('problem' in answer && asked === now) asked = undefined;
    });
  }
  return asked;
}

/** The roles of the person; none when the backend did not say. */
async function roles(): Promise<string[]> {
  const answer = await read();
  return 'person' in answer ? (answer.person.roles ?? []) : [];
}

export default { read, roles };

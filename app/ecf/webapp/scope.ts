/**
 * What the frame of the page chose and the pages follow (requirements D58): the project every
 * list and number is scoped to. The backend learns it from a header of each request.
 */
const state = { project: '' };

export default {
  /** The id of the project, or an empty text for all projects. */
  project(): string {
    return state.project;
  },
  setProject(id: string | null | undefined): void {
    state.project = id ?? '';
  },
  /** The headers of a request to the backend. Without a project the header is taken away. */
  headers(): Record<string, string | undefined> {
    return { 'ECF-Project': state.project === '' ? undefined : state.project };
  },
  /** The same for `fetch`, which takes no header without a value. */
  fetchHeaders(): Record<string, string> {
    return state.project === ''
      ? { accept: 'application/json' }
      : { accept: 'application/json', 'ECF-Project': state.project };
  },
};

Check the change against these points. Report only what you find; do not list points that are fine.

1. Acceptance criteria: every criterion of the requirement is implemented, and nothing is built that the requirement did not ask for.
2. Correctness: the code does what it claims for ordinary input, for empty input, and at the limits of its values. Errors are handled where they occur or passed on deliberately; none is swallowed.
3. Security: authorisation is checked before data is read or changed on behalf of a user. No dynamic statement is built from input that was not checked. No credentials or personal data in code or logs.
4. Database access: no SELECT inside a loop where one statement would do; no SELECT * where few fields are used; changes to the database happen in one place.
5. Tests: new behaviour has a unit test that would fail without it. Existing tests still fit the code they test.
6. Clean core: only released APIs and extension points of SAP are used, unless the design says otherwise. Name each use of an object of SAP that is not released.
7. Maintainability: names say what a thing is; a method does one thing; nothing is copied that could be shared.
8. The change itself: it contains only what belongs to the requirement, and no leftovers such as commented-out code or debugging output.

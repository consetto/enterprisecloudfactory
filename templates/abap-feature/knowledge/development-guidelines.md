Development guidelines of the project. Replace this text with your own.

- Custom objects start with Z. Classes are named ZCL_, interfaces ZIF_, CDS views ZI_ (interface views) or ZC_ (consumption views).
- FORM routines, obsolete language elements and direct access to SAP tables without a released API need a reason in the design.
- Every public method of a new class has a unit test.
- Messages for users come from a message class, never from literals in the code.
- Mandatory: no hard-coded client, user or system name; no authorisation check left out with a comment that says it will follow.

ABAP Cloud or classic objects. This is the place where the project says it, and the design, the code and the review follow it:

- New code is written in ABAP for Cloud Development (classes, CDS, RAP) where the system allows it. A classic object, such as a report, a function group or a table without an entity on it, needs a reason in the design.
- An existing classic object stays what it is when it is changed. It is not rewritten in passing.
- Example for a project that works with classic objects, in place of the two rules above: "Lists and batch programs are reports with a selection screen; the logic is in a class that the report calls. Interfaces to other systems are function modules that can be called remotely. ABAP Cloud is used for new apps only."

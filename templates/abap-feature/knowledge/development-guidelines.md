Development guidelines of the project. Replace this text with your own.

- Custom objects start with Z. Classes are named ZCL_, interfaces ZIF_, CDS views ZI_ (interface views) or ZC_ (consumption views).
- New code is written in ABAP for Cloud Development where the system allows it; classic statements such as FORM routines, obsolete language elements and direct access to SAP tables without a released API need a reason in the design.
- Every public method of a new class has a unit test.
- Messages for users come from a message class, never from literals in the code.
- Mandatory: no hard-coded client, user or system name; no authorisation check left out with a comment that says it will follow.

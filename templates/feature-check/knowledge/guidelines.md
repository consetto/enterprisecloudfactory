Development guidelines of the project. Replace this text with your own.

- Custom objects start with Z. Classes are named ZCL_, interfaces ZIF_, CDS views ZI_ (interface views) or ZC_ (consumption views).
- Clean core: new code uses the released APIs and extension points of SAP. A classic API that is not released needs a reason in the design. Mandatory: no modification of an object of SAP, and no direct change to a table of SAP.
- New code is written in ABAP for Cloud Development where the system allows it; classic statements such as FORM routines and obsolete language elements need a reason in the design.
- Every public method of a new class has a unit test.
- Messages for users come from a message class, never from literals in the code.
- Mandatory: no hard-coded client, user or system name; no authorisation check left out with a comment that says it will follow.

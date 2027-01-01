Guidelines of the project for solutions:

- Standard first. Use what SAP delivers before anything is built. Configuration comes before extension, extension before custom development.
- Clean core. Extensions use released APIs and the extension points SAP provides: key user extensibility, the ABAP Cloud development model with the ABAP RESTful Application Programming Model and CDS, and side-by-side extensions on SAP BTP. Modifications of SAP objects are not an option.
- ABAP Cloud or classic objects. New solutions use the ABAP Cloud development model; an existing classic object may be changed as what it is. A project that works with classic objects writes its own rule here in place of this one, for example: "Lists and batch programs are reports; ABAP Cloud is used for new apps only." The assessment then follows that rule.
- Custom objects live in the customer namespace (Z or Y, or a registered namespace) and in packages of their own.
- A solution that needs an object or API that is not released is level C or D and needs the approval of the architect. Say so in the review.
- Authorisations, data protection and performance belong to a requirement, not to a later phase.

(For the process admin: adapt these to the rules of your project.)

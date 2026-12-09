// Loads the editor, which is built as browser modules and not as UI5 modules. Kept in a file
// the build leaves as it is, so that the import below stays the browser's own.
sap.ui.define([], () => (url) => import(url));

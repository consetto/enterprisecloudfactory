// Notes what the content security policy refused, so that the spike can list it.
window.ecfViolations = [];
document.addEventListener('securitypolicyviolation', (event) => {
  const entry = `${event.effectiveDirective} | ${event.blockedURI} | ${event.sourceFile ?? ''}:${event.lineNumber ?? ''}`;
  if (!window.ecfViolations.includes(entry)) window.ecfViolations.push(entry);
  console.warn('[ecf-csp]', entry);
});

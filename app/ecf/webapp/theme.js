// Before UI5 starts: the theme the person chose in this browser the last time, so that the page
// does not start in another one. Without a choice, light or dark as the browser says. What the
// person chose is kept in ECF; the frame of the page corrects this once it has asked.
(() => {
  const themes = {
    light: 'sap_horizon',
    dark: 'sap_horizon_dark',
    'contrast-black': 'sap_horizon_hcb',
    'contrast-white': 'sap_horizon_hcw',
  };
  let choice = 'device';
  try {
    choice = window.localStorage.getItem('ecf.theme') || 'device';
  } catch {
    // A browser that keeps nothing: as the device says.
  }
  const device = window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'sap_horizon_dark'
    : 'sap_horizon';
  window['sap-ui-config'] = { theme: themes[choice] || device };
})();

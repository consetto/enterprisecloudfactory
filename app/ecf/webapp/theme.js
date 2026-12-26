// Before UI5 starts: the theme the person chose in this browser the last time, so that the page
// does not start in another one. Without a choice, light or dark as the browser says. What the
// person chose is kept in ECF; the frame of the page corrects this once it has asked.
//
// The language: the texts of ECF are English only so far, so UI5 is told to speak English too;
// otherwise its own texts ("Go", "No data") would come in the language of the browser, between
// English ones. Dates and numbers stay as the person's browser writes them.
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
  const config = { theme: themes[choice] || device, language: 'en' };
  // Only a tag UI5 can read: one it cannot would stop the start of the page.
  const formats = window.navigator.language;
  if (typeof formats === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(formats)) {
    config.formatLocale = formats;
  }
  window['sap-ui-config'] = config;
})();

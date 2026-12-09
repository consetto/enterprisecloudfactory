// Before UI5 starts: the light or the dark Horizon theme, as the browser says.
window['sap-ui-config'] = {
  theme: window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'sap_horizon_dark'
    : 'sap_horizon',
};

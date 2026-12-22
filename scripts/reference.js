globalThis.Scalar.createApiReference('#app', {
  url: '/openapi.json',
  theme: 'default',
  localization: { locale: document.documentElement.lang },
  telemetry: false,
  agent: { disabled: true },
  mcp: { disabled: true },
  hideOpenInAiLinks: true,
  withDefaultFonts: false,
  hideClientButton: true,
  persistAuth: false,
  showDeveloperTools: 'never',
  hideTestRequestButton: false,
  darkMode:
    document.documentElement.dataset.theme === 'dark' ||
    (document.documentElement.dataset.theme === 'system' &&
      matchMedia('(prefers-color-scheme: dark)').matches),
  authentication: {
    preferredSecurityScheme: 'personal',
    securitySchemes: { personal: { token: '' } },
  },
})

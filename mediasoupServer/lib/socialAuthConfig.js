// Social login provider configuration.
//
// Providers are configured exclusively through admin-managed runtime config
// (auth.social.* keys). The single input shape is the object produced by
// auth.js from the runtime config snapshot:
//
//   {
//     providersCsv: string,
//     discord:   { clientId: string, clientSecret: string },
//     google:    { clientId: string, clientSecret: string },
//     apple:     { clientId: string, clientSecret: string },
//     microsoft: { clientId: string, clientSecret: string, tenantId: string }
//   }

const PROVIDER_DEFINITIONS = [
  { id: 'discord', name: 'Discord' },
  { id: 'google', name: 'Google' },
  { id: 'apple', name: 'Apple' },
  { id: 'microsoft', name: 'Microsoft' }
];

function readTrimmedString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function parseProviderFilter(providersCsv) {
  const configured = (typeof providersCsv === 'string' ? providersCsv : '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return configured.length > 0 ? new Set(configured) : null;
}

export function getConfiguredSocialProviders(socialConfig) {
  if (!socialConfig || typeof socialConfig !== 'object') {
    throw new TypeError('socialConfig must be the runtime social configuration object');
  }

  const providerFilter = parseProviderFilter(socialConfig.providersCsv);
  const providers = [];

  for (const { id, name } of PROVIDER_DEFINITIONS) {
    if (providerFilter && !providerFilter.has(id)) {
      continue;
    }

    const credentials = socialConfig[id] || {};
    const clientId = readTrimmedString(credentials.clientId);
    const clientSecret = readTrimmedString(credentials.clientSecret);
    if (!clientId || !clientSecret) {
      continue;
    }

    const config = { clientId, clientSecret, disableIdTokenSignIn: true };
    if (id === 'microsoft') {
      const tenantId = readTrimmedString(credentials.tenantId);
      if (tenantId) {
        config.tenantId = tenantId;
      }
    }

    providers.push({ id, name, config });
  }

  return providers;
}

export function buildSocialProvidersConfig(providers) {
  return providers.reduce((acc, provider) => {
    acc[provider.id] = provider.config;
    return acc;
  }, {});
}

export function buildSocialAccountLinkingConfig({ socialLoginEnabled, providerIds }) {
  const allowedProviderIds = new Set(
    (Array.isArray(providerIds) ? providerIds : [])
      .map((providerId) => (providerId || ''))
      .filter(Boolean)
  );

  return {
    enabled: socialLoginEnabled === true && allowedProviderIds.size > 0,
    allowDifferentEmails: false,
    allowUnlinkingAll: false,
    updateUserInfoOnLink: false
  };
}

export function getPublicSocialProviderMetadata(providers) {
  return providers.map(provider => ({
    id: provider.id,
    name: provider.name
  }));
}

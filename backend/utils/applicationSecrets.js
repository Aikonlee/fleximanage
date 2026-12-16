// Drop credential material after app-specific shaping (which may set keysExist).
function stripExposedConfigurationSecrets (item) {
  if (!item || !item.configuration || typeof item.configuration !== 'object') {
    return item;
  }
  delete item.configuration.keys;
  const gsuite = item.configuration.authentications &&
    item.configuration.authentications.gsuite;
  if (gsuite && Array.isArray(gsuite.domains)) {
    gsuite.domains = gsuite.domains.map(domain => {
      if (!domain || typeof domain !== 'object') return domain;
      const cleaned = { ...domain };
      delete cleaned.privateKey;
      return cleaned;
    });
  }
  return item;
}

// Serialize populated documents first, then strip every nested app on a response-only copy.
function stripNestedApplicationSecrets (value) {
  return JSON.parse(JSON.stringify(value), (key, item) => stripExposedConfigurationSecrets(item));
}

module.exports = { stripExposedConfigurationSecrets, stripNestedApplicationSecrets };

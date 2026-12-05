'use strict';

const ComponentReleaseVerifier = require('./ComponentReleaseVerifier');

const candidateFields = {
  package: /^[a-z0-9][a-z0-9+.-]*$/,
  device_release: /^[0-9]+\.[0-9]+\.[0-9]+$/,
  component_version: /^[0-9][A-Za-z0-9.+:~-]*$/,
  architecture: /^[a-z0-9][a-z0-9-]*$/,
  sha256: /^[a-f0-9]{64}$/,
  signing_fingerprint: /^[A-F0-9]{40}$/,
  debUrl: /^https:\/\/deb\.opensource-opennetworking\.org\/current\/.+\.deb$/
};

// The pinned adapter is the authority for release identity. Check the shape
// again at the persistence boundary without maintaining a second set of pins.
function validatedCandidate (candidate) {
  if (!candidate || Object.getPrototypeOf(candidate) !== Object.prototype ||
      Object.keys(candidate).length !== Object.keys(candidateFields).length + 1) {
    throw new Error('Invalid verified candidate structure');
  }

  const fields = {};
  for (const [field, pattern] of Object.entries(candidateFields)) {
    const value = candidate[field];
    if (!Object.hasOwn(candidate, field) || typeof value !== 'string' ||
        value !== value.trim() || !pattern.test(value)) {
      throw new Error(`Invalid verified candidate ${field}`);
    }
    fields[field] = value;
  }

  const { filename } = candidate;
  if (!Object.hasOwn(candidate, 'filename') || typeof filename !== 'string' ||
      !filename.endsWith('.deb') || filename.split('/').some(part =>
    !part || /[^A-Za-z0-9_+~.-]/.test(part) || part === '.' || part === '..')) {
    throw new Error('Invalid verified candidate filename');
  }
  return { ...fields, filename };
}

// Invoke manually with trusted verifier configuration from development code.
// Production uses the periodic scheduler, which requires the explicit
// COMPONENT_RELEASE_POLL_ENABLED=true opt-in.
async function pollOnce (verifierOptions) {
  if (process.env.NODE_ENV === 'production' &&
      process.env.COMPONENT_RELEASE_POLL_ENABLED !== 'true') {
    throw new Error('Component release polling requires COMPONENT_RELEASE_POLL_ENABLED=true');
  }
  if (process.env.NODE_ENV !== 'development' &&
      process.env.NODE_ENV !== 'production') {
    throw new Error('Component release polling requires NODE_ENV=development or production');
  }

  const verified = await ComponentReleaseVerifier.verifyCandidate(verifierOptions);
  const candidate = validatedCandidate(verified);
  const verifiedAt = new Date();
  const _id = JSON.stringify([candidate.package, candidate.component_version, candidate.sha256]);
  const observation = {
    ...candidate,
    verifiedAt,
    status: 'paused',
    audit: { event: 'discovered', at: verifiedAt }
  };

  const ComponentReleaseObservation = require('../models/ComponentReleaseObservation');
  let result;
  try {
    result = await ComponentReleaseObservation.updateOne(
      { _id },
      { $setOnInsert: observation },
      { upsert: true, runValidators: true }
    );
  } catch (error) {
    const { code, keyPattern, keyValue } = error ?? {};
    if (code !== 11000 ||
        keyPattern?._id !== 1 || Object.keys(keyPattern).length !== 1 ||
        keyValue?._id !== _id || Object.keys(keyValue).length !== 1) {
      throw error;
    }
    const existing = await ComponentReleaseObservation.exists({ _id }).read('primary');
    if (existing?._id !== _id) throw error;
    return { key: _id, discovered: false };
  }
  if (!result.acknowledged) throw new Error('Component release observation write not acknowledged');
  return { key: _id, discovered: result.upsertedCount === 1 };
}

module.exports = { pollOnce };

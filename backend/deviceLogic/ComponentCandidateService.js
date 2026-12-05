'use strict';

const createError = require('http-errors');
const { randomUUID } = require('crypto');
const { types: { isDate } } = require('util');
const { verifyCandidate } = require('./ComponentReleaseVerifier');

const SLOT = 'component-candidate';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const DEVICE_ID = new RegExp(`^(?:${UUID.source}|${OBJECT_ID.source})$`);
const PIN = Object.freeze({
  packageName: 'flexiwan-agent',
  version: '6.6.7-1',
  sha256: '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e',
  debUrl: 'https://deb.opensource-opennetworking.org/current/pool/main/' +
      'f/flexiwan-agent/' +
      '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e/' +
      'flexiwan-agent_amd64.deb'
});

function requirePinned (candidate) {
  if (!candidate || Object.keys(PIN).some(key => candidate[key] !== PIN[key])) {
    throw new Error('Candidate does not match the pinned component');
  }
}

function requireUuid (uuid) {
  if (typeof uuid !== 'string' || !DEVICE_ID.test(uuid)) {
    throw new Error('Device UUID/ID must be canonical lowercase');
  }
}

function requireDate (value) {
  if (!isDate(value) || !Number.isFinite(value.getTime())) {
    throw new Error('A valid Date is required');
  }
  return new Date(value.getTime());
}

function audit (action, actor, at, details) {
  if (typeof actor !== 'string' || !actor.trim()) {
    throw new Error('An audit actor is required');
  }
  return { action, actor, at, ...details };
}

class ComponentCandidateService {
  constructor ({
    model = require('../models/ComponentCandidate'),
    verifier = verifyCandidate,
    verifierOptions,
    clock = () => new Date()
  } = {}) {
    this.model = model;
    this.verifier = verifier;
    this.verifierOptions = verifierOptions;
    this.clock = clock;
    this.PIN = PIN;
  }

  async register ({ allowedDeviceUuids, actor }) {
    if (!Array.isArray(allowedDeviceUuids) || !allowedDeviceUuids.length) {
      throw new Error('An explicit device UUID allowlist is required');
    }
    const allowlist = [...allowedDeviceUuids];
    for (const uuid of allowlist) requireUuid(uuid);
    if (new Set(allowlist).size !== allowlist.length) {
      throw new Error('Duplicate allowlist UUID');
    }
    const verified = await this.verifier(this.verifierOptions);
    requirePinned(verified && {
      packageName: verified.package,
      version: verified.component_version,
      sha256: verified.sha256,
      debUrl: verified.debUrl
    });
    return this.model.create({
      _id: SLOT,
      ...PIN,
      allowedDeviceUuids: allowlist,
      status: 'paused',
      audit: [audit('registered', actor, requireDate(this.clock()))]
    });
  }

  async schedule ({ deviceUuid, scheduledAt, actor }) {
    const date = requireDate(scheduledAt);
    const state = await this._read();
    this._requireAllowed(state, deviceUuid);
    const now = requireDate(this.clock());
    if (state.lease?.deviceUuid === deviceUuid && state.lease.expiresAt > now) {
      throw new Error('Cannot reschedule a device with a live lease');
    }
    const targets = state.targets.filter(target => target.deviceUuid !== deviceUuid);
    targets.push({ deviceUuid, scheduledAt: date });
    return this._update(state, { targets }, audit('scheduled', actor, now, {
      deviceUuid, scheduledAt: date
    }));
  }

  async pause ({ actor }) {
    return this._setStatus('paused', 'paused', actor);
  }

  async resume ({ actor }) {
    return this._setStatus('active', 'resumed', actor);
  }

  // This reserves control-plane eligibility by default. The explicit
  // allowDispatch flag is only set by the dispatcher after its own gates.
  async acquireLease ({ deviceUuid, actor, ttlMs, allowDispatch = false }) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300_000) {
      throw new Error('Lease duration must be between 1 and 300000 milliseconds');
    }
    const state = await this._read();
    this._requireAllowed(state, deviceUuid);
    const now = requireDate(this.clock());
    const target = state.targets.find(entry => entry.deviceUuid === deviceUuid);
    if (state.status !== 'active' || !target ||
            !(isDate(target.scheduledAt) && target.scheduledAt <= now)) {
      throw new Error('Device is not eligible');
    }
    if (state.lease && !(isDate(state.lease.expiresAt) && state.lease.expiresAt <= now)) {
      throw new Error('A lease is already active or has invalid expiry');
    }
    const lease = {
      id: randomUUID(),
      deviceUuid,
      acquiredAt: now,
      expiresAt: requireDate(new Date(now.getTime() + ttlMs))
    };
    const updated = await this._update(state, { lease }, audit('leased', actor, now, {
      deviceUuid, leaseId: lease.id
    }));
    return { lease: updated.lease, dispatchAllowed: allowDispatch };
  }

  async releaseLease ({ deviceUuid, leaseId, actor }) {
    const state = await this._read();
    this._requireAllowed(state, deviceUuid);
    const now = requireDate(this.clock());
    const lease = state.lease;
    if (!lease || lease.id !== leaseId || lease.deviceUuid !== deviceUuid ||
            !(isDate(lease.expiresAt) && lease.expiresAt > now) ||
            !(isDate(lease.acquiredAt) && lease.acquiredAt <= now)) {
      throw new Error('Lease is stale or does not belong to the device');
    }
    return this._update(state, { lease: null }, audit('released', actor, now, {
      deviceUuid, leaseId
    }));
  }

  async _setStatus (status, action, actor) {
    const state = await this._read();
    return this._update(state, { status }, audit(action, actor, requireDate(this.clock())));
  }

  async read () {
    const state = await this.model.findById(SLOT).lean();
    if (!state) return null;
    requirePinned(state);
    if (!Number.isSafeInteger(state.revision) || state.revision < 0) {
      throw new Error('Invalid candidate revision');
    }
    return state;
  }

  async _read () {
    const state = await this.read();
    if (!state) throw new Error('Component candidate is not registered');
    return state;
  }

  async allowDevice ({ deviceUuid, actor }) {
    requireUuid(deviceUuid);
    const state = await this._read();
    if (state.allowedDeviceUuids.includes(deviceUuid)) return state;
    const now = requireDate(this.clock());
    const updated = await this.model.findOneAndUpdate(
      { _id: SLOT, ...PIN, revision: state.revision },
      {
        $addToSet: { allowedDeviceUuids: deviceUuid },
        $inc: { revision: 1 },
        $push: { audit: audit('allowed', actor, now, { deviceUuid }) }
      },
      { new: true, runValidators: true }
    ).lean();
    if (!updated) throw new Error('Candidate changed concurrently');
    return updated;
  }

  _requireAllowed (state, deviceUuid) {
    requireUuid(deviceUuid);
    if (!state.allowedDeviceUuids.includes(deviceUuid)) {
      throw createError(403, 'Device UUID is not allowlisted');
    }
  }

  async _update (state, fields, entry) {
    const updated = await this.model.findOneAndUpdate(
      { _id: SLOT, ...PIN, revision: state.revision },
      { $set: fields, $inc: { revision: 1 }, $push: { audit: entry } },
      { new: true, runValidators: true }
    ).lean();
    if (!updated) throw new Error('Candidate changed concurrently');
    return updated;
  }
}

ComponentCandidateService.PIN = PIN;
module.exports = ComponentCandidateService;

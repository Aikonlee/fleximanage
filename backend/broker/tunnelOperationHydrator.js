// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const { getMajorVersion } = require('../versioning');
const { getSameReachableLanSubnet } = require('../deviceLogic/tunnelEndpointSelection');

const DEVICE_POPULATE_FIELDS =
  '_id machineId name hostname versions interfaces IKEv2 bgp staticroutes';

const SUPPORTED_TUNNEL_ACTIONS = new Set(['reprovision', 'rollback', 'add', 'remove']);
const VALID_TUNNEL_SIDES = new Set(['deviceA', 'deviceB']);
const DISPATCHABLE_REPROVISION_STATES = Object.freeze({
  reprovision: new Set(['preparing', 'queued']),
  rollback: new Set(['rollback_preparing', 'rollback_queued'])
});
const TERMINAL_REPROVISION_STATES = new Set(['completed', 'rolled_back']);

const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----|-----BEGIN [A-Z0-9 ]+-----/gi;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/gi;

function sanitizeErrorMessage (message) {
  if (message === null || message === undefined) return '';
  return String(message)
    .replace(PEM_BLOCK_PATTERN, '[REDACTED]')
    .replace(JWT_PATTERN, '[REDACTED]')
    .replace(HEX_SECRET_PATTERN, '[REDACTED]');
}

class TunnelHydrationError extends Error {
  constructor (message, { code = 'HYDRATION_FAILED', staleRevision = false } = {}) {
    super(sanitizeErrorMessage(message));
    this.name = 'TunnelHydrationError';
    this.code = code;
    this.staleRevision = Boolean(staleRevision);
  }
}

function toPlain (value) {
  if (!value) return null;
  if (typeof value.toObject === 'function') return value.toObject();
  return value;
}

function toIdString (value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (value instanceof mongoose.Types.ObjectId) return value.toString();
  if (typeof value === 'object' && value._id !== null && value._id !== undefined) {
    return toIdString(value._id);
  }
  return String(value);
}

function isValidNonNegativeInt (value) {
  return Number.isInteger(value) && value >= 0;
}

function getTunnelGeneration (tunnel) {
  if (!tunnel || tunnel.lifecycleGeneration === undefined || tunnel.lifecycleGeneration === null) {
    return 0;
  }
  return isValidNonNegativeInt(tunnel.lifecycleGeneration) ? tunnel.lifecycleGeneration : null;
}

function getOpGeneration (op) {
  if (!op || op.tunnelGeneration === undefined || op.tunnelGeneration === null) {
    return 0;
  }
  return isValidNonNegativeInt(op.tunnelGeneration) ? op.tunnelGeneration : null;
}

function getRequiredIntentGeneration (record, fence) {
  const intent = record && record.intent && typeof record.intent === 'object' ? record.intent : {};
  if (!isValidNonNegativeInt(intent.lifecycleGeneration)) {
    throw new TunnelHydrationError(
      `Tunnel ${fence.action} intent for opId=${fence.opId} is missing required ` +
      'lifecycleGeneration',
      { code: 'MISSING_LIFECYCLE_GENERATION' }
    );
  }
  return { intent, intentGeneration: intent.lifecycleGeneration };
}

function computeSecretFingerprint (tunnel) {
  if (!tunnel || typeof tunnel !== 'object') return null;
  if (tunnel.encryptionMethod === 'psk' && !tunnel.peer && hasAllPskKeys(tunnel.tunnelKeys)) {
    return crypto.createHash('sha256')
      .update(tunnel.tunnelKeys.key1)
      .update('\0')
      .update(tunnel.tunnelKeys.key2)
      .update('\0')
      .update(tunnel.tunnelKeys.key3)
      .update('\0')
      .update(tunnel.tunnelKeys.key4)
      .digest('hex');
  }
  if (tunnel.encryptionMethod === 'ikev2') {
    if (tunnel.peer && typeof tunnel.peer.psk === 'string') {
      return crypto.createHash('sha256').update(tunnel.peer.psk).digest('hex');
    }
    if (tunnel.deviceA?.IKEv2?.certificate && tunnel.deviceB?.IKEv2?.certificate) {
      return crypto.createHash('sha256')
        .update(String(tunnel.deviceA.IKEv2.certificate))
        .update('\0')
        .update(String(tunnel.deviceB.IKEv2.certificate))
        .digest('hex');
    }
  }
  return null;
}

function hasAllPskKeys (tunnelKeys) {
  if (!tunnelKeys || typeof tunnelKeys !== 'object') return false;
  return ['key1', 'key2', 'key3', 'key4'].every(
    (k) => typeof tunnelKeys[k] === 'string' && tunnelKeys[k].length > 0
  );
}

function wrapAggregatedTasks (tasks) {
  if (!Array.isArray(tasks) || tasks.length <= 1) return tasks;
  return [{
    entity: 'agent',
    message: 'aggregated',
    params: { requests: tasks }
  }];
}

function findTunnelInterfaces (tunnel) {
  const ifcAId = toIdString(tunnel.interfaceA);
  const ifcBId = toIdString(tunnel.interfaceB);
  const ifcA = (tunnel.deviceA && Array.isArray(tunnel.deviceA.interfaces)
    ? tunnel.deviceA.interfaces
    : []).find((ifc) => toIdString(ifc._id) === ifcAId) || null;
  const ifcB = (tunnel.deviceB && Array.isArray(tunnel.deviceB.interfaces)
    ? tunnel.deviceB.interfaces
    : []).find((ifc) => toIdString(ifc._id) === ifcBId) || null;
  return { ifcA, ifcB };
}

function buildTunnelView (tunnel, usePrivateEndpointsOverride) {
  const plainTunnel = toPlain(tunnel);
  const plainAdv = plainTunnel.advancedOptions ? { ...toPlain(plainTunnel.advancedOptions) } : {};
  const usePrivate = typeof usePrivateEndpointsOverride === 'boolean'
    ? usePrivateEndpointsOverride
    : plainAdv.usePrivateEndpoints === true;

  return {
    ...plainTunnel,
    deviceA: toPlain(tunnel.deviceA),
    deviceB: toPlain(tunnel.deviceB),
    peer: toPlain(tunnel.peer),
    org: toPlain(tunnel.org),
    tunnelKeys: plainTunnel.tunnelKeys ? { ...toPlain(plainTunnel.tunnelKeys) } : null,
    advancedOptions: {
      ...plainAdv,
      usePrivateEndpoints: usePrivate
    }
  };
}

function assertPreservedPskKeys ({ addTasks, side, tunnel }) {
  if (tunnel.encryptionMethod !== 'psk' || tunnel.peer) {
    return;
  }
  const addTask = Array.isArray(addTasks)
    ? addTasks.find((t) => t && t.message === 'add-tunnel')
    : null;
  const ipsec = addTask && addTask.params ? addTask.params.ipsec : null;
  const localSa = ipsec ? ipsec['local-sa'] : null;
  const remoteSa = ipsec ? ipsec['remote-sa'] : null;

  const deviceBAgentVersion = tunnel.deviceB && tunnel.deviceB.versions &&
    tunnel.deviceB.versions.agent;
  const isSwappedDeviceB = side === 'deviceB' && getMajorVersion(deviceBAgentVersion) >= 4;

  const expectedLocalCrypto = isSwappedDeviceB ? tunnel.tunnelKeys.key3 : tunnel.tunnelKeys.key1;
  const expectedLocalIntegr = isSwappedDeviceB ? tunnel.tunnelKeys.key4 : tunnel.tunnelKeys.key2;
  const expectedRemoteCrypto = isSwappedDeviceB ? tunnel.tunnelKeys.key1 : tunnel.tunnelKeys.key3;
  const expectedRemoteIntegr = isSwappedDeviceB ? tunnel.tunnelKeys.key2 : tunnel.tunnelKeys.key4;

  if (
    !localSa ||
    !remoteSa ||
    localSa['crypto-key'] !== expectedLocalCrypto ||
    localSa['integr-key'] !== expectedLocalIntegr ||
    remoteSa['crypto-key'] !== expectedRemoteCrypto ||
    remoteSa['integr-key'] !== expectedRemoteIntegr
  ) {
    throw new TunnelHydrationError(
      'Prepared tunnel tasks did not preserve authoritative stored PSK keys',
      { code: 'PSK_INTEGRITY_MISMATCH' }
    );
  }
}

async function assertAuthoritativeOutboxRevision ({
  outboxStore,
  authoritativeRevisionProvider,
  fence,
  dispatchToken
}) {
  if (outboxStore && typeof outboxStore.findOne === 'function') {
    const newer = await outboxStore.findOne({
      entityType: 'tunnel',
      entityId: fence.entityId,
      machineId: fence.machineId,
      revision: { $gt: fence.revision }
    });
    if (newer) {
      throw new TunnelHydrationError(
        `Tunnel operation opId=${fence.opId} rev=${fence.revision} superseded by ` +
        `rev=${newer.revision}`,
        { code: 'SUPERSEDED_REVISION', staleRevision: true }
      );
    }

    if (dispatchToken) {
      const owned = await outboxStore.findOne({
        opId: fence.opId,
        machineId: fence.machineId,
        entityType: 'tunnel',
        entityId: fence.entityId,
        revision: fence.revision,
        status: 'dispatching',
        dispatchToken
      });
      if (!owned) {
        throw new TunnelHydrationError(
          `Dispatch claim lost during tunnel hydration for opId=${fence.opId}`,
          { code: 'DISPATCH_CLAIM_LOST' }
        );
      }
    }
  }

  if (typeof authoritativeRevisionProvider === 'function') {
    const auth = await authoritativeRevisionProvider(fence);
    if (!auth || auth.revision !== fence.revision ||
        (auth.opId !== undefined && auth.opId !== fence.opId)) {
      throw new TunnelHydrationError(
        `Authoritative revision mismatch during hydration for opId=${fence.opId} ` +
        `rev=${fence.revision}`,
        { code: 'AUTHORITATIVE_REVISION_MISMATCH', staleRevision: true }
      );
    }
  }
}

function validateRecordAndFence (record, fence) {
  if (!record || typeof record !== 'object' || !fence || typeof fence !== 'object') {
    throw new TunnelHydrationError('Outbox record and fence envelope are required', {
      code: 'INVALID_INPUT'
    });
  }
  if (fence.entityType !== 'tunnel' || record.entityType !== 'tunnel') {
    throw new TunnelHydrationError(
      `Tunnel hydrator cannot process entityType=${fence.entityType}`,
      { code: 'INVALID_ENTITY_TYPE' }
    );
  }
  if (!Number.isInteger(fence.revision) || fence.revision < 1) {
    throw new TunnelHydrationError('Fence revision must be a positive integer', {
      code: 'INVALID_REVISION'
    });
  }
  if (
    record.opId !== fence.opId ||
    record.revision !== fence.revision ||
    String(record.entityId) !== String(fence.entityId) ||
    record.machineId !== fence.machineId ||
    record.side !== fence.side ||
    record.action !== fence.action
  ) {
    throw new TunnelHydrationError(
      `Outbox record does not match fence envelope for opId=${fence.opId}`,
      { code: 'RECORD_FENCE_MISMATCH' }
    );
  }
  if (!VALID_TUNNEL_SIDES.has(fence.side)) {
    throw new TunnelHydrationError(
      `Tunnel hydration requires side "deviceA" or "deviceB", got "${fence.side}"`,
      { code: 'INVALID_SIDE' }
    );
  }
  if (!SUPPORTED_TUNNEL_ACTIONS.has(fence.action)) {
    throw new TunnelHydrationError(
      `Unsupported tunnel hydration action "${fence.action}"`,
      { code: 'UNSUPPORTED_ACTION' }
    );
  }
  if (!mongoose.Types.ObjectId.isValid(fence.entityId)) {
    throw new TunnelHydrationError(`Invalid tunnel entityId "${fence.entityId}"`, {
      code: 'INVALID_ENTITY_ID'
    });
  }
  const orgId = toIdString(record.org);
  if (!mongoose.Types.ObjectId.isValid(orgId)) {
    throw new TunnelHydrationError(`Invalid organization ID "${orgId}"`, {
      code: 'INVALID_ORG_ID'
    });
  }
  return { orgId };
}

async function loadAuthoritativeTunnel ({ tunnelsModel, entityId, orgId }) {
  let tunnel;
  try {
    const query = tunnelsModel.findOne({
      _id: new mongoose.Types.ObjectId(entityId),
      org: new mongoose.Types.ObjectId(orgId)
    });
    if (query && typeof query.populate === 'function') {
      tunnel = await query
        .populate('deviceA', DEVICE_POPULATE_FIELDS)
        .populate('deviceB', DEVICE_POPULATE_FIELDS)
        .populate('peer')
        .populate('org');
    } else {
      tunnel = await query;
    }
  } catch (err) {
    throw new TunnelHydrationError(
      `Failed to load authoritative tunnel ${entityId}: ${err && err.message ? err.message : err}`,
      { code: 'ENTITY_LOAD_FAILED' }
    );
  }

  if (!tunnel) {
    throw new TunnelHydrationError(
      `Authoritative tunnel ${entityId} not found in organization ${orgId}`,
      { code: 'ENTITY_NOT_FOUND' }
    );
  }
  if (toIdString(tunnel._id) !== entityId || toIdString(tunnel.org) !== orgId) {
    throw new TunnelHydrationError(
      `Authoritative tunnel ${entityId} identity or organization mismatch`,
      { code: 'ENTITY_MISMATCH' }
    );
  }
  return tunnel;
}

function validateTunnelEntityAndIntent ({ tunnel, record, fence }) {
  const { intent, intentGeneration } = getRequiredIntentGeneration(record, fence);
  const tunnelGen = getTunnelGeneration(tunnel);

  if (tunnelGen === null) {
    throw new TunnelHydrationError('Authoritative tunnel has invalid lifecycleGeneration', {
      code: 'ENTITY_INVALID'
    });
  }

  if (intentGeneration !== tunnelGen) {
    throw new TunnelHydrationError(
      `Tunnel lifecycleGeneration mismatch: intent=${intentGeneration}, ` +
      `authoritative=${tunnelGen}`,
      { code: 'SUPERSEDED_GENERATION', staleRevision: true }
    );
  }

  if (!isValidNonNegativeInt(tunnel.num)) {
    throw new TunnelHydrationError('Authoritative tunnel has invalid tunnel number', {
      code: 'ENTITY_INVALID'
    });
  }
  if (intent.tunnelNum !== undefined && intent.tunnelNum !== tunnel.num) {
    throw new TunnelHydrationError(
      `Tunnel number mismatch: intent=${intent.tunnelNum}, authoritative=${tunnel.num}`,
      { code: 'ENTITY_MISMATCH' }
    );
  }

  if (intent.encryptionMethod !== undefined &&
      intent.encryptionMethod !== tunnel.encryptionMethod) {
    throw new TunnelHydrationError(
      `Tunnel encryptionMethod mismatch: intent=${intent.encryptionMethod}, ` +
      `authoritative=${tunnel.encryptionMethod}`,
      { code: 'ENTITY_MISMATCH' }
    );
  }

  const targetDevice = fence.side === 'deviceA' ? tunnel.deviceA : tunnel.deviceB;
  if (fence.side === 'deviceB' && tunnel.peer) {
    throw new TunnelHydrationError('Peer tunnel cannot hydrate deviceB tasks', {
      code: 'ENTITY_MISMATCH'
    });
  }
  if (!targetDevice || typeof targetDevice !== 'object' || !targetDevice.machineId) {
    throw new TunnelHydrationError(
      `Authoritative tunnel ${fence.entityId} is missing populated ${fence.side}`,
      { code: 'ENTITY_INCOMPLETE' }
    );
  }
  if (targetDevice.machineId !== fence.machineId) {
    throw new TunnelHydrationError(
      `Authoritative ${fence.side} machineId mismatch for tunnel ${fence.entityId}`,
      { code: 'MACHINE_ID_MISMATCH' }
    );
  }

  return { intent, tunnelGen };
}

function validateReprovisionOperation ({ tunnel, fence, intent, tunnelGen }) {
  if (tunnel.isActive !== true) {
    throw new TunnelHydrationError(
      `Authoritative tunnel ${fence.entityId} is inactive and cannot be hydrated ` +
      `for ${fence.action}`,
      { code: 'ENTITY_INACTIVE' }
    );
  }
  if (tunnel.isPending === true) {
    throw new TunnelHydrationError(
      `Authoritative tunnel ${fence.entityId} is pending and cannot be hydrated ` +
      `for ${fence.action}`,
      { code: 'ENTITY_PENDING' }
    );
  }
  if (tunnel.peer || !tunnel.deviceA || !tunnel.deviceB) {
    throw new TunnelHydrationError(
      `Endpoint ${fence.action} requires an active device-to-device tunnel`,
      { code: 'ENTITY_INCOMPLETE' }
    );
  }

  const op = tunnel.endpointReprovision;
  if (!op || typeof op !== 'object') {
    throw new TunnelHydrationError(
      `Authoritative tunnel ${fence.entityId} has no endpointReprovision operation state`,
      { code: 'OPERATION_MISSING' }
    );
  }

  const opGen = getOpGeneration(op);
  if (opGen === null || opGen !== tunnelGen) {
    throw new TunnelHydrationError(
      `Tunnel endpointReprovision generation mismatch: op=${op.tunnelGeneration}, ` +
      `tunnel=${tunnelGen}`,
      { code: 'SUPERSEDED_GENERATION', staleRevision: true }
    );
  }

  if (op.operationId !== fence.opId) {
    throw new TunnelHydrationError(
      `Tunnel operation opId=${fence.opId} superseded by authoritative ` +
      `operationId=${op.operationId}`,
      { code: 'SUPERSEDED_OPERATION', staleRevision: true }
    );
  }

  if (op.action !== fence.action) {
    throw new TunnelHydrationError(
      `Tunnel endpointReprovision action mismatch: fence=${fence.action}, ` +
      `authoritative=${op.action}`,
      { code: 'OPERATION_ACTION_MISMATCH', staleRevision: true }
    );
  }

  if (TERMINAL_REPROVISION_STATES.has(op.state)) {
    throw new TunnelHydrationError(
      `Tunnel endpointReprovision opId=${fence.opId} is already terminal (${op.state})`,
      { code: 'OPERATION_ALREADY_TERMINAL', staleRevision: true }
    );
  }

  const allowedStates = DISPATCHABLE_REPROVISION_STATES[fence.action];
  if (!allowedStates || !allowedStates.has(op.state)) {
    throw new TunnelHydrationError(
      `Tunnel endpointReprovision state "${op.state}" is not dispatchable for ${fence.action}`,
      { code: 'OPERATION_NOT_DISPATCHABLE' }
    );
  }

  const opSide = op[fence.side];
  if (opSide && opSide.machineId && opSide.machineId !== fence.machineId) {
    throw new TunnelHydrationError(
      `Tunnel endpointReprovision ${fence.side} machineId mismatch`,
      { code: 'MACHINE_ID_MISMATCH' }
    );
  }
  if (opSide && (opSide.status === 'completed' || opSide.status === 'not_required')) {
    throw new TunnelHydrationError(
      `Tunnel endpointReprovision ${fence.side} is already satisfied (${opSide.status})`,
      { code: 'SIDE_ALREADY_SATISFIED', staleRevision: true }
    );
  }

  const targetUsePrivate = op.targetUsePrivateEndpoints === true;
  if (intent.targetUsePrivateEndpoints !== undefined &&
      intent.targetUsePrivateEndpoints !== targetUsePrivate) {
    throw new TunnelHydrationError(
      'Outbox intent targetUsePrivateEndpoints disagrees with authoritative operation',
      { code: 'INTENT_MISMATCH' }
    );
  }
  if (intent.previousUsePrivateEndpoints !== undefined &&
      intent.previousUsePrivateEndpoints !== (op.previousUsePrivateEndpoints === true)) {
    throw new TunnelHydrationError(
      'Outbox intent previousUsePrivateEndpoints disagrees with authoritative operation',
      { code: 'INTENT_MISMATCH' }
    );
  }

  return { targetUsePrivate };
}

function validateTunnelSecretsAndEndpoints ({
  tunnel,
  targetUsePrivate,
  requireInterfaces = true
}) {
  if (!tunnel.org || typeof tunnel.org !== 'object' ||
      typeof tunnel.org.tunnelRange !== 'string' || tunnel.org.tunnelRange.length === 0) {
    throw new TunnelHydrationError(
      'Authoritative tunnel organization is missing populated tunnelRange',
      { code: 'ENTITY_INCOMPLETE' }
    );
  }

  if (requireInterfaces) {
    const { ifcA, ifcB } = findTunnelInterfaces(tunnel);
    if (!ifcA || (!tunnel.peer && !ifcB)) {
      throw new TunnelHydrationError(
        'Authoritative tunnel WAN interfaces not found on participating devices',
        { code: 'ENTITY_INCOMPLETE' }
      );
    }
    if (targetUsePrivate === true && !getSameReachableLanSubnet(ifcA, ifcB)) {
      throw new TunnelHydrationError(
        'Private endpoints require both WAN interfaces in the same private IPv4 subnet ' +
        'and gateway',
        { code: 'ENDPOINT_INVARIANT_FAILED' }
      );
    }
  }

  if (tunnel.encryptionMethod === 'psk' && !tunnel.peer && !hasAllPskKeys(tunnel.tunnelKeys)) {
    throw new TunnelHydrationError(
      'Authoritative tunnel is missing stored PSK keys; refusing to hydrate or regenerate keys',
      { code: 'MISSING_PSK_KEYS' }
    );
  }

  if (tunnel.encryptionMethod === 'ikev2') {
    if (tunnel.peer) {
      if (typeof tunnel.peer !== 'object' ||
          typeof tunnel.peer.psk !== 'string' || tunnel.peer.psk.length === 0) {
        throw new TunnelHydrationError(
          'Authoritative peer tunnel is missing stored IKEv2 PSK',
          { code: 'MISSING_PEER_PSK' }
        );
      }
    } else if (!tunnel.deviceA?.IKEv2?.certificate || !tunnel.deviceB?.IKEv2?.certificate) {
      throw new TunnelHydrationError(
        'Authoritative IKEv2 tunnel devices are missing certificates',
        { code: 'MISSING_IKEV2_CERT' }
      );
    }
  }
}

function validateAuthoritativeTunnelState ({
  tunnel,
  record,
  fence,
  expectedSnapshot = null
}) {
  const { intent, tunnelGen } = validateTunnelEntityAndIntent({ tunnel, record, fence });
  let targetUsePrivate = null;

  if (fence.action === 'reprovision' || fence.action === 'rollback') {
    ({ targetUsePrivate } = validateReprovisionOperation({
      tunnel,
      fence,
      intent,
      tunnelGen
    }));
    validateTunnelSecretsAndEndpoints({
      tunnel,
      targetUsePrivate,
      requireInterfaces: true
    });
  } else if (fence.action === 'add') {
    if (tunnel.isActive !== true) {
      throw new TunnelHydrationError(
        `Authoritative tunnel ${fence.entityId} is inactive and cannot be hydrated for add`,
        { code: 'ENTITY_INACTIVE' }
      );
    }
    if (tunnel.isPending === true) {
      throw new TunnelHydrationError(
        `Authoritative tunnel ${fence.entityId} is pending and cannot be hydrated for add`,
        { code: 'ENTITY_PENDING' }
      );
    }
    targetUsePrivate = Boolean(
      tunnel.advancedOptions && tunnel.advancedOptions.usePrivateEndpoints === true
    );
    if (intent.targetUsePrivateEndpoints !== undefined &&
        intent.targetUsePrivateEndpoints !== targetUsePrivate) {
      throw new TunnelHydrationError(
        'Outbox intent targetUsePrivateEndpoints disagrees with authoritative tunnel config',
        { code: 'INTENT_MISMATCH' }
      );
    }
    validateTunnelSecretsAndEndpoints({
      tunnel,
      targetUsePrivate,
      requireInterfaces: true
    });
  }

  const secretFingerprint = (fence.action === 'remove') ? null : computeSecretFingerprint(tunnel);
  const snapshot = {
    tunnelNum: tunnel.num,
    encryptionMethod: tunnel.encryptionMethod,
    targetUsePrivate,
    secretFingerprint
  };

  if (expectedSnapshot) {
    if (
      snapshot.tunnelNum !== expectedSnapshot.tunnelNum ||
      snapshot.encryptionMethod !== expectedSnapshot.encryptionMethod ||
      snapshot.targetUsePrivate !== expectedSnapshot.targetUsePrivate ||
      (expectedSnapshot.secretFingerprint !== null &&
        snapshot.secretFingerprint !== expectedSnapshot.secretFingerprint)
    ) {
      throw new TunnelHydrationError(
        `Authoritative tunnel ${fence.entityId} state drifted after task materialization`,
        { code: 'MATERIALIZED_STATE_DRIFT' }
      );
    }
  }

  return { intent, tunnelGen, targetUsePrivate, snapshot };
}

function getDefaultTunnelsModel () {
  return require('../models/tunnels');
}

function getDefaultDependencies () {
  const Tunnels = getDefaultTunnelsModel();
  const { prepareTunnelAddJob, prepareTunnelRemoveJob } = require('../deviceLogic/tunnels');
  return {
    tunnelsModel: Tunnels,
    prepareTunnelAddJob,
    prepareTunnelRemoveJob
  };
}

function createTunnelPreSendValidator (deps = {}) {
  // Authoritative tunnel operation/lifecycle revalidation used both after async task builders
  // and immediately before socket send inside preDispatchFence.verifyPreSendFence.
  // Residual TOCTOU note: bounded MongoDB rereads close the async-builder and hydration-to-send
  // windows (including mutations that change operationId/state/lifecycleGeneration without a
  // higher outbox revision), but cannot eliminate the irreducible gap between the final DB read
  // snapshot and socket.send(...) / remote flexiagent execution; closing that residual requires
  // device-side monotonic revision/generation enforcement.
  return async function revalidateTunnelOperation (record, fence, context = {}) {
    const { orgId } = validateRecordAndFence(record, fence);
    getRequiredIntentGeneration(record, fence);

    const tunnelsModel = deps.tunnelsModel || getDefaultTunnelsModel();
    const tunnel = await loadAuthoritativeTunnel({
      tunnelsModel,
      entityId: fence.entityId,
      orgId
    });

    validateAuthoritativeTunnelState({
      tunnel,
      record,
      fence,
      expectedSnapshot: context.materializedSnapshot || null
    });

    return { allowed: true };
  };
}

function createTunnelOperationHydrator (deps = {}) {
  const verifyPreSend = createTunnelPreSendValidator(deps);

  async function hydrateTunnelOperation (record, fence, context = {}) {
    const { orgId } = validateRecordAndFence(record, fence);

    const outboxStore = context.outboxStore || deps.outboxStore || null;
    const authoritativeRevisionProvider =
      context.authoritativeRevisionProvider || deps.authoritativeRevisionProvider || null;
    const dispatchToken = context.dispatchToken || null;

    // Step 1: Verify authoritative outbox revision BEFORE loading secrets from Mongo.
    await assertAuthoritativeOutboxRevision({
      outboxStore,
      authoritativeRevisionProvider,
      fence,
      dispatchToken
    });

    // Require captured lifecycleGeneration for all mutation intents (including remove)
    // before loading secrets or materializing tasks.
    getRequiredIntentGeneration(record, fence);

    const resolvedDeps = (deps.tunnelsModel && deps.prepareTunnelAddJob &&
      deps.prepareTunnelRemoveJob)
      ? deps
      : { ...getDefaultDependencies(), ...deps };

    // Step 2: Load authoritative tunnel entity & secrets directly from Mongo into broker memory.
    const tunnel = await loadAuthoritativeTunnel({
      tunnelsModel: resolvedDeps.tunnelsModel,
      entityId: fence.entityId,
      orgId
    });

    // Step 3: Validate entity identity, required lifecycleGeneration, side/machineId binding,
    // operation state, secrets, and endpoint invariants before task materialization.
    const { targetUsePrivate, snapshot } = validateAuthoritativeTunnelState({
      tunnel,
      record,
      fence
    });

    let sideTasks = [];
    const sideIdx = fence.side === 'deviceA' ? 0 : 1;

    if (fence.action === 'reprovision' || fence.action === 'rollback') {
      const view = buildTunnelView(tunnel, targetUsePrivate);
      let removePair;
      let addPair;
      try {
        removePair = await resolvedDeps.prepareTunnelRemoveJob(view, true);
        addPair = await resolvedDeps.prepareTunnelAddJob(view, view.org, true);
      } catch (err) {
        if (err instanceof TunnelHydrationError) throw err;
        throw new TunnelHydrationError(
          `Failed to materialize ${fence.action} tasks for tunnel ${fence.entityId}: ` +
          `${err && err.message ? err.message : err}`,
          { code: 'TASK_MATERIALIZATION_FAILED' }
        );
      }

      const removeSide = Array.isArray(removePair && removePair[sideIdx])
        ? removePair[sideIdx]
        : [];
      const addSide = Array.isArray(addPair && addPair[sideIdx]) ? addPair[sideIdx] : [];
      assertPreservedPskKeys({ addTasks: addSide, side: fence.side, tunnel: view });
      sideTasks = wrapAggregatedTasks([...removeSide, ...addSide]);
    } else if (fence.action === 'add') {
      const view = buildTunnelView(tunnel, targetUsePrivate);
      let addPair;
      try {
        addPair = await resolvedDeps.prepareTunnelAddJob(view, view.org, false);
      } catch (err) {
        if (err instanceof TunnelHydrationError) throw err;
        throw new TunnelHydrationError(
          `Failed to materialize add tasks for tunnel ${fence.entityId}: ` +
          `${err && err.message ? err.message : err}`,
          { code: 'TASK_MATERIALIZATION_FAILED' }
        );
      }
      const addSide = Array.isArray(addPair && addPair[sideIdx]) ? addPair[sideIdx] : [];
      assertPreservedPskKeys({ addTasks: addSide, side: fence.side, tunnel: view });
      sideTasks = wrapAggregatedTasks(addSide);
    } else if (fence.action === 'remove') {
      const view = buildTunnelView(tunnel);
      let removePair;
      try {
        removePair = await resolvedDeps.prepareTunnelRemoveJob(view, false);
      } catch (err) {
        if (err instanceof TunnelHydrationError) throw err;
        throw new TunnelHydrationError(
          `Failed to materialize remove tasks for tunnel ${fence.entityId}: ` +
          `${err && err.message ? err.message : err}`,
          { code: 'TASK_MATERIALIZATION_FAILED' }
        );
      }
      const removeSide = Array.isArray(removePair && removePair[sideIdx])
        ? removePair[sideIdx]
        : [];
      sideTasks = wrapAggregatedTasks(removeSide);
    }

    if (!Array.isArray(sideTasks) || sideTasks.length === 0) {
      throw new TunnelHydrationError(
        `Hydrator produced no tasks for tunnel ${fence.entityId} (${fence.side}/${fence.action})`,
        { code: 'EMPTY_HYDRATED_TASKS' }
      );
    }

    // Step 4: Re-verify authoritative outbox revision AND re-read/revalidate authoritative tunnel
    // operation/lifecycle state after async task builders complete.
    await assertAuthoritativeOutboxRevision({
      outboxStore,
      authoritativeRevisionProvider,
      fence,
      dispatchToken
    });
    await verifyPreSend(record, fence, {
      outboxStore,
      authoritativeRevisionProvider,
      dispatchToken,
      materializedSnapshot: snapshot
    });

    if (typeof context.onMaterializedSnapshot === 'function') {
      context.onMaterializedSnapshot(snapshot);
    }

    return sideTasks;
  }

  hydrateTunnelOperation.verifyPreSend = verifyPreSend;
  return hydrateTunnelOperation;
}

const revalidateTunnelOperation = createTunnelPreSendValidator();
const hydrateTunnelOperation = createTunnelOperationHydrator();

module.exports = {
  DEVICE_POPULATE_FIELDS,
  SUPPORTED_TUNNEL_ACTIONS,
  TunnelHydrationError,
  sanitizeErrorMessage,
  createTunnelPreSendValidator,
  revalidateTunnelOperation,
  createTunnelOperationHydrator,
  hydrateTunnelOperation
};

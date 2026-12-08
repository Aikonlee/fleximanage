// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const {
  armLegacyReplayRecovery,
  readLegacyReplayRecovery,
  reserveLegacyReplayRecovery
} = require('./legacyReplayRecovery');
const {
  mintLegacyReplayPermitForCommittedClaim
} = require('./legacyReplayJournal');
const {
  getLegacyReplayRecoveryModel
} = require('../models/legacyReplayRecovery');
const {
  getLegacyReplayJournalModel
} = require('../models/legacyReplayJournal');

function denied (reason, extra = {}) {
  return Object.freeze({
    granted: false,
    permit: null,
    reason,
    ...extra
  });
}

/**
 * Prepares a recovery-scoped Stage 2 permit without sending anything.
 *
 * Sequence: reserve (if missing) -> arm (if reserved) -> mint once from the committed journal
 * claim and armed recovery record. Every uncertain transition returns no permit. This module is
 * intentionally not imported by broker/transport/sync code; wiring remains a separate review.
 */
async function prepareLegacyReplayRecoveryPermit ({
  recoveryStore = null,
  journalStore = null,
  connection = null,
  identity,
  now = new Date()
} = {}) {
  const resolvedRecoveryStore = recoveryStore || getLegacyReplayRecoveryModel();
  const resolvedJournalStore = journalStore || getLegacyReplayJournalModel();

  let current = await readLegacyReplayRecovery({
    recoveryStore: resolvedRecoveryStore,
    identity
  });
  if (!current.found) {
    const reserved = await reserveLegacyReplayRecovery({
      recoveryStore: resolvedRecoveryStore,
      identity,
      now
    });
    if (reserved.status === 'unknown') {
      return denied('reservation_write_unknown', { ambiguous: true });
    }
    if (reserved.status !== 'reserved' && reserved.status !== 'duplicate') {
      return denied('reservation_denied', { status: reserved.status });
    }
    current = await readLegacyReplayRecovery({
      recoveryStore: resolvedRecoveryStore,
      identity
    });
    if (!current.found) {
      return denied('reservation_not_visible', { ambiguous: true });
    }
  }

  if (current.status === 'reserved') {
    const armed = await armLegacyReplayRecovery({
      recoveryStore: resolvedRecoveryStore,
      journalStore: resolvedJournalStore,
      connection,
      identity,
      expectedVersion: current.version
    });
    if (armed.status === 'unknown') {
      const reread = await readLegacyReplayRecovery({
        recoveryStore: resolvedRecoveryStore,
        identity
      });
      if (!reread.found || reread.status !== 'armed') {
        return denied('recovery_arm_unknown', { ambiguous: true });
      }
      current = reread;
    } else if (armed.status !== 'armed') {
      const reread = await readLegacyReplayRecovery({
        recoveryStore: resolvedRecoveryStore,
        identity
      });
      if (!reread.found || reread.status !== 'armed') {
        return denied('recovery_arm_denied', { status: armed.status });
      }
      current = reread;
    } else {
      current = { ...current, status: 'armed', version: armed.version };
    }
  }

  if (current.status !== 'armed') {
    return denied('recovery_not_armed', { status: current.status });
  }

  return mintLegacyReplayPermitForCommittedClaim({
    store: resolvedJournalStore,
    recoveryStore: resolvedRecoveryStore,
    deploymentNamespace: identity.deploymentNamespace,
    kueJobId: identity.kueJobId,
    ownerId: identity.ownerExecutionToken,
    now
  });
}

module.exports = {
  prepareLegacyReplayRecoveryPermit
};

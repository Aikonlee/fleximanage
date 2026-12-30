// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2019  flexiWAN Ltd.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/* eslint-disable max-len */
jest.mock('../periodic', () => () => ({}));
jest.mock('../../websocket/Connections', () => {
  const connections = {
    registerStatusCallback: jest.fn(),
    getDeviceInfo: jest.fn(),
    isSocketAlive: jest.fn(),
    redisClient: { mget: jest.fn() }
  };
  return () => connections;
});
jest.mock('../../models/analytics/deviceStats', () => ({}));
jest.mock('../../models/notifications', () => ({}));
jest.mock('../../models/notificationsConf', () => ({}));
jest.mock('../../models/analytics/applicationStats', () => ({}));
jest.mock('../../models/organizations', () => ({}));
jest.mock('../../models/devices', () => ({ devices: {} }));
jest.mock('../../models/tunnels', () => ({
  find: jest.fn(),
  collection: { bulkWrite: jest.fn() }
}));
jest.mock('../../logging/logging', () => () => ({ warn: jest.fn() }));
jest.mock('../../notifications/notifications', () => () => ({}));
jest.mock('../../configs', () => () => ({ get: jest.fn() }));
jest.mock('../../deviceLogic/IKEv2', () => ({}));
jest.mock('../../limiters/reconfigErrors', () => ({}));
jest.mock('../../utils/deviceUtils', () => ({}));
jest.mock('../../utils/httpUtils', () => ({ getRedisAuthUrl: () => ({}) }));
jest.mock('../../utils/highAvailability', () => () => ({}));
jest.mock('redis', () => ({ createClient: () => ({ on: jest.fn() }) }));

const deviceStatus = require('../deviceStatus')();
const statusesInDb = require('../statusesInDb')();
const connections = require('../../websocket/Connections')();
const tunnels = require('../../models/tunnels');

let deviceStatsMsg;

beforeEach(() => {
  deviceStatsMsg = [{
    stats: {
      'GigabitEthernet0/8/0': {
        tx_bytes: 744.0,
        tx_pkts: 4.0,
        rx_pkts: 4.0,
        rx_bytes: 344.0
      },
      'GigabitEthernet0/3/0': {
        tx_bytes: 1024.0,
        tx_pkts: 6.0,
        rx_pkts: 25.0,
        rx_bytes: 4583.0
      }
    },
    tunnel_stats: { },
    running: true,
    state: 'running',
    stateReason: 'Test message',
    ok: 1,
    period: 30.253661155700684,
    utc: 1562659449.337439
  }];
});

describe('validateDevStatsMessage', () => {
  // Happy path
  it('Should be a valid message if all fields exists and contain valid values', () => {
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toMatchObject({ valid: true, err: '' });
  });

  it('Should be a valid message if message is an empty array', () => {
    const result = deviceStatus.validateDevStatsMessage([]);
    expect(result).toMatchObject({ valid: true, err: '' });
  });

  it('Should be a valid message if message.stats contains no interfaces', () => {
    deviceStatsMsg[0].stats = {};
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toMatchObject({ valid: true, err: '' });
  });

  // Test required fields
  it('Should be a valid message if message `running` field is missing', () => {
    const { running, ...validMsg } = deviceStatsMsg[0];
    const result = deviceStatus.validateDevStatsMessage([validMsg]);
    expect(result).toEqual(expect.objectContaining({ valid: true }));
  });

  it('Should be an invalid message if message `ok` field is missing', () => {
    const { ok, ...invalidMsg } = deviceStatsMsg[0];
    const result = deviceStatus.validateDevStatsMessage([invalidMsg]);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be an invalid message if message `period` field is missing', () => {
    const { period, ...invalidMsg } = deviceStatsMsg[0];
    const result = deviceStatus.validateDevStatsMessage([invalidMsg]);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be an invalid message if message `utc` field is missing', () => {
    const { utc, ...invalidMsg } = deviceStatsMsg[0];
    const result = deviceStatus.validateDevStatsMessage([invalidMsg]);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be an invalid message if message `stats` field is missing one of its fields', () => {
    // eslint-disable-next-line camelcase
    const { rx_bytes, ...invalidStats } = deviceStatsMsg[0].stats['GigabitEthernet0/8/0'];
    deviceStatsMsg[0].stats = invalidStats;
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  // Test fields values
  it('Should be an invalid message if message `running` field is not a boolean', () => {
    deviceStatsMsg[0].running = 'not-boolean';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be a valid message if state field is `stopped`', () => {
    deviceStatsMsg[0].state = 'stopped';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: true }));
  });

  it('Should be a valid message if state field is `failed`', () => {
    deviceStatsMsg[0].state = 'failed';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: true }));
  });

  it('Should be an invalid message if state field is `not running`', () => {
    deviceStatsMsg[0].state = 'not running';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be a valid message if stateReason field is empty', () => {
    deviceStatsMsg[0].stateReason = '';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: true }));
  });

  it('Should be a valid message if state field is missing', () => {
    const { state, ...validMsg } = deviceStatsMsg[0];
    const result = deviceStatus.validateDevStatsMessage([validMsg]);
    expect(result).toEqual(expect.objectContaining({ valid: true }));
  });

  it('Should be a valid message if stateReason field is missing', () => {
    const { stateReason, ...validMsg } = deviceStatsMsg[0];
    const result = deviceStatus.validateDevStatsMessage([validMsg]);
    expect(result).toEqual(expect.objectContaining({ valid: true }));
  });

  it('Should be an invalid message if message `ok` field  is not a number', () => {
    deviceStatsMsg[0].ok = 'not-a-number';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be an invalid message if message `period` field  is not a number', () => {
    deviceStatsMsg[0].period = 'not-a-number';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be an invalid message if message `utc` field  is not a number', () => {
    deviceStatsMsg[0].utc = 'not-a-time-stamp';
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be an invalid message if message `stats` field  contains invalid interface name', () => {
    deviceStatsMsg[0].stats = {
      'invalid@interface': {
        tx_bytes: 744.0,
        tx_pkts: 4.0,
        rx_pkts: 4.0,
        rx_bytes: 344.0
      }
    };
    const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
    expect(result).toEqual(expect.objectContaining({ valid: false }));
  });

  it('Should be an invalid message if message `stats` field contains invalid fields', () => {
    const fields = ['tx_bytes', 'tx_pkts', 'rx_pkts', 'rx_bytes'];
    for (const field of fields) {
      deviceStatsMsg[0].stats[field] = 'invalid-stat-value';
      const result = deviceStatus.validateDevStatsMessage(deviceStatsMsg);
      expect(result).toEqual(expect.objectContaining({ valid: false }));
      deviceStatsMsg[0].stats[field] = 0;
    }
  });
});

describe('setDeviceStatus WAN monitoring', () => {
  const machineId = 'wan-monitor';
  const org = '64b000000000000000000001';
  const report = { state: 'running', period: 30, stats: {} };
  const monitoring = {
    'pci:0000:02:00.00': {
      connected: true,
      drop_rate: 0,
      rtt: 208.1,
      ifname: 'GigabitEthernet2/0/0'
    }
  };

  beforeEach(async () => {
    deviceStatus.status[machineId] = { state: 'running' };
    await deviceStatus.setDeviceStatus(machineId, { org }, { ...report, wan_monitoring: monitoring });
  });

  afterEach(() => deviceStatus.removeDeviceStatus(machineId));

  it('stores a copy of the probe statistics keyed by interface devId', () => {
    const stored = deviceStatus.getDeviceStatus(machineId).wan_monitoring;
    expect(stored).toEqual(monitoring);
    expect(stored).not.toBe(monitoring);
  });

  it.each([['absent', {}], ['empty', { wan_monitoring: {} }]])(
    'clears previous probe statistics when wan_monitoring is %s',
    async (_, update) => {
      await deviceStatus.setDeviceStatus(machineId, { org }, { ...report, ...update });
      expect(deviceStatus.getDeviceStatus(machineId).wan_monitoring).toEqual({});
    }
  );
});

describe('HA tunnel status deltas', () => {
  const org = '64b000000000000000000001';
  const tunnelNum = 42;
  const deviceA = { machineId: 'endpoint-a' };
  const deviceB = { machineId: 'endpoint-b' };
  const tunnel = { num: tunnelNum, deviceA, deviceB };
  let topology;

  const report = ({ machineId }, status) => {
    deviceStatus.statusCallback(machineId, {
      state: 'running',
      tunnelStatus: { [tunnelNum]: { status } }
    });
  };

  const expectWrite = (status, call = 1) => {
    expect(tunnels.collection.bulkWrite).toHaveBeenNthCalledWith(call, [{
      updateMany: {
        filter: { org: expect.anything(), num: { $in: [tunnelNum] } },
        update: { $set: { status } }
      }
    }]);
  };

  beforeEach(() => {
    jest.resetAllMocks();
    topology = [tunnel];
    connections.getDeviceInfo.mockImplementation(machineId => ({
      org,
      deviceObj: 'device-id',
      ready: true,
      isConnected: true,
      socket: machineId === deviceA.machineId ? {} : null
    }));
    connections.isSocketAlive.mockImplementation(socket => Boolean(socket));
    connections.redisClient.mget.mockImplementation((keys, callback) => {
      callback(null, keys.map(key => key === 'fw-conn:endpoint-a' ? 'local' : 'remote'));
    });
    tunnels.find.mockReturnValue({
      populate: jest.fn().mockReturnThis(),
      lean: jest.fn().mockImplementation(async () => topology)
    });
    deviceStatus.removeDeviceStatus(deviceA.machineId);
    deviceStatus.removeDeviceStatus(deviceB.machineId);
    deviceStatus.clearTunnelsStatusByOrg(org);
  });

  it('queues a down delta received from another node', () => {
    report(deviceB, 'down');
    expect(deviceStatus.getTunnelsStatusByOrg(org)).toEqual({
      [tunnelNum]: { [deviceB.machineId]: 'down' }
    });
  });

  it('keeps a two-ended tunnel down when only one endpoint reports up', async () => {
    report(deviceA, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('down');
  });

  it('keeps a tunnel up when the remote endpoint is ready and has a live lease', async () => {
    report(deviceA, 'up');
    report(deviceB, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up');
  });

  it('rejects stale cached connectivity when the remote lease has expired', async () => {
    report(deviceA, 'up');
    report(deviceB, 'up');
    connections.redisClient.mget.mockImplementation((keys, callback) => {
      callback(null, keys.map(key => key === 'fw-conn:endpoint-a' ? 'local' : null));
    });
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('down');
  });

  it('defers the write when lease verification fails and retries on refresh', async () => {
    report(deviceA, 'up');
    report(deviceB, 'up');
    connections.redisClient.mget.mockImplementationOnce((keys, callback) => {
      callback(new Error('lease read failed'));
    });

    await statusesInDb.updateTunnelsStatuses();
    expect(tunnels.collection.bulkWrite).not.toHaveBeenCalled();
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up');
  });

  it('queues a close, waits out the lease, and accepts a fresh up report', async () => {
    report(deviceA, 'up');
    report(deviceB, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up');

    deviceStatus.deviceConnectionClosed(deviceA.machineId);
    expect(deviceStatus.getDeviceStatus(deviceA.machineId)).toBeUndefined();
    expect(deviceStatus.getTunnelsStatusByOrg(org)).toHaveProperty(String(tunnelNum));
    await statusesInDb.updateTunnelsStatuses();
    expect(tunnels.collection.bulkWrite).toHaveBeenCalledTimes(1);

    const liveLeases = connections.redisClient.mget.getMockImplementation();
    connections.redisClient.mget.mockImplementation((keys, callback) => {
      callback(null, keys.map(key => key === 'fw-conn:endpoint-b' ? 'remote' : null));
    });
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('down', 2);

    connections.redisClient.mget.mockImplementation(liveLeases);
    report(deviceA, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up', 3);
  });

  it('reconciles a remote lease expiry without a local close or a new tunnel report', async () => {
    report(deviceA, 'up');
    report(deviceB, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up');

    connections.redisClient.mget.mockImplementation((keys, callback) => {
      callback(null, keys.map(key => key === 'fw-conn:endpoint-a' ? 'local' : null));
    });
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('down', 2);
  });

  it('lets a fresh remote up report supersede a close during handoff', async () => {
    report(deviceA, 'up');
    report(deviceB, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up');

    deviceStatus.deviceConnectionClosed(deviceA.machineId);
    await statusesInDb.updateTunnelsStatuses();
    expect(tunnels.collection.bulkWrite).toHaveBeenCalledTimes(1);

    connections.getDeviceInfo.mockReturnValue({ org, deviceObj: 'device-id', ready: true });
    connections.redisClient.mget.mockImplementation((keys, callback) => {
      callback(null, keys.map(() => 'new-owner'));
    });
    report(deviceA, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up', 2);
  });

  it('retries a failed bulk write on the next refresh', async () => {
    report(deviceA, 'up');
    report(deviceB, 'up');
    tunnels.collection.bulkWrite.mockRejectedValueOnce(new Error('write failed'));

    await statusesInDb.updateTunnelsStatuses();
    await statusesInDb.updateTunnelsStatuses();
    await statusesInDb.updateTunnelsStatuses();

    expect(tunnels.collection.bulkWrite).toHaveBeenCalledTimes(2);
    expectWrite('up', 1);
    expectWrite('up', 2);
  });

  it('combines an unchanged endpoint with the latest endpoint transitions', async () => {
    report(deviceA, 'up');
    report(deviceB, 'down');
    await statusesInDb.updateTunnelsStatuses();
    report(deviceB, 'up');
    await statusesInDb.updateTunnelsStatuses();
    report(deviceB, 'down');
    await statusesInDb.updateTunnelsStatuses();

    expectWrite('down', 1);
    expectWrite('up', 2);
    expectWrite('down', 3);
  });

  it('keeps a peer tunnel up with its managed endpoint up', async () => {
    topology = [{ num: tunnelNum, deviceA, peer: 'peer-id' }];
    report(deviceA, 'up');
    await statusesInDb.updateTunnelsStatuses();
    expectWrite('up');
  });

  it('persists a local tunnel delta while its notification is pending', async () => {
    report(deviceA, 'down');
    report(deviceB, 'up');
    let finishNotification;
    const notification = new Promise(resolve => { finishNotification = resolve; });
    const generateKey = jest.spyOn(deviceStatus, 'generateTunnelNotificationKey')
      .mockReturnValue(notification);
    const sendNotification = jest.spyOn(deviceStatus, 'handleNotificationSending')
      .mockImplementation(() => {});
    const customNotifications = jest.spyOn(deviceStatus, 'isCustomNotificationsSupported')
      .mockReturnValue(true);
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    const stats = deviceStatus.setDeviceStatus(deviceA.machineId, { org }, {
      state: 'running',
      tunnel_stats: { [tunnelNum]: { status: 'up' } }
    });

    try {
      await Promise.resolve();
      expect(generateKey).toHaveBeenCalledTimes(1);
      await statusesInDb.updateTunnelsStatuses();
      expectWrite('up');
    } finally {
      finishNotification();
      await stats;
      generateKey.mockRestore();
      sendNotification.mockRestore();
      customNotifications.mockRestore();
      log.mockRestore();
    }
  });

  it.each(['failure', 'success'])(
    'keeps a newer reversal when an in-flight write ends in %s',
    async outcome => {
      report(deviceA, 'up');
      report(deviceB, 'up');
      let finishWrite;
      let writeStarted;
      const started = new Promise(resolve => { writeStarted = resolve; });
      tunnels.collection.bulkWrite.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishWrite = () => outcome === 'failure' ? reject(new Error('write failed')) : resolve();
        writeStarted();
      }));
      const refresh = statusesInDb.updateTunnelsStatuses();
      await Promise.race([started, refresh]);
      expectWrite('up');

      report(deviceB, 'down');
      await statusesInDb.updateTunnelsStatuses();
      expect(tunnels.collection.bulkWrite).toHaveBeenCalledTimes(1);
      finishWrite();
      await refresh;
      await statusesInDb.updateTunnelsStatuses();

      expectWrite('down', 2);
    }
  );
});

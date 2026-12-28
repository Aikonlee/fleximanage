'use strict';

jest.mock('../../models/devices', () => ({
  devices: {
    findOne: jest.fn(),
    find: jest.fn()
  }
}));
jest.mock('../../models/tunnels', () => ({
  find: jest.fn(() => ({ populate: jest.fn().mockResolvedValue([]) })),
  updateMany: jest.fn()
}));
jest.mock('../../models/linkMonitors', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  deleteOne: jest.fn()
}));
jest.mock('../../utils/deviceQueue', () => {
  const addJob = jest.fn();
  return Object.assign(jest.fn(() => ({ addJob })), { addJob });
});
jest.mock('../../utils/membershipUtils', () => ({
  getAccessTokenOrgList: jest.fn()
}));
jest.mock('../../configs', () => () => ({ get: () => 'test-config' }));

const mongoose = require('mongoose');
const { devices } = require('../../models/devices');
const LinkMonitors = require('../../models/linkMonitors');
const deviceQueueFactory = require('../../utils/deviceQueue');
const { getAccessTokenOrgList } = require('../../utils/membershipUtils');
const { buildInterfaces } = require('../interfaces');
const { transformInterfaces } = require('../jobParameters');
const { sync, buildDeviceLinkMonitorTasks } = require('../linkMonitors');
const { queueModifyDeviceJob } = require('../modifyDevice');
const LinkMonitorsService = require('../../services/LinkMonitorsService');

const objectId = () => new mongoose.Types.ObjectId();

const makeInterface = (overrides = {}) => ({
  devId: 'eth0',
  IPv4: '192.0.2.10',
  IPv4Mask: '24',
  IPv6: '',
  IPv6Mask: '',
  dhcp: 'no',
  isAssigned: true,
  type: 'WAN',
  pathlabels: [],
  routing: 'NONE',
  deviceType: 'dpdk',
  configuration: {},
  monitorInternet: false,
  ...overrides
});

const buildParams = ifc => buildInterfaces(
  [ifc],
  { helloInterval: 10, deadInterval: 40 },
  '6.6.7'
)[0];

describe('link monitor interface parameters', () => {
  test('sends monitor id from raw and populated references, preserving legacy true', () => {
    const rawId = objectId();
    const populatedId = objectId();
    expect(buildParams(makeInterface({ linkMonitor: rawId })).monitorInternet)
      .toBe(rawId.toString());
    expect(buildParams(makeInterface({ linkMonitor: { _id: populatedId } })).monitorInternet)
      .toBe(populatedId.toString());
    expect(buildParams(makeInterface({ monitorInternet: true })).monitorInternet).toBe(true);
  });

  test('omits false monitoring and non-WAN monitoring parameters', () => {
    expect(buildParams(makeInterface({ monitorInternet: false })))
      .not.toHaveProperty('monitorInternet');
    expect(buildParams(makeInterface({ type: 'LAN', monitorInternet: true })))
      .not.toHaveProperty('monitorInternet');
  });

  test('modify-interface transformed values change when the selected monitor changes', () => {
    const original = makeInterface({ linkMonitor: objectId() });
    const updated = makeInterface({ linkMonitor: objectId() });
    const transformed = ifc => transformInterfaces(
      [ifc],
      { helloInterval: 10, deadInterval: 40 },
      '6.6.7'
    )[0];

    expect(transformed(original).monitorInternet)
      .not.toBe(transformed(updated).monitorInternet);
  });
});

describe('link monitor full sync requests', () => {
  const org = objectId();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('emits deduplicated requests for referenced same-org ICMP and HTTP monitors', async () => {
    const icmpId = objectId();
    const httpId = objectId();
    const unusedId = objectId();
    const unreferencedId = objectId();
    const otherOrg = objectId();
    const device = {
      versions: { agent: '6.4.0' },
      interfaces: [
        makeInterface({ linkMonitor: icmpId }),
        makeInterface({ linkMonitor: { _id: icmpId } }),
        makeInterface({ linkMonitor: httpId }),
        makeInterface({ linkMonitor: unusedId })
      ]
    };
    const allMonitors = [
      {
        _id: icmpId,
        org,
        type: 'icmp',
        servers: ['192.0.2.1'],
        timeout: 1000,
        attempts: 2,
        threshold: 70
      },
      {
        _id: httpId,
        org,
        type: 'http',
        urls: ['https://example.test'],
        timeout: 2000,
        attempts: 3,
        threshold: 80
      },
      {
        _id: unusedId,
        org: otherOrg,
        type: 'icmp',
        servers: ['192.0.2.2'],
        timeout: 1000,
        attempts: 2,
        threshold: 70
      },
      {
        _id: unreferencedId,
        org,
        type: 'icmp',
        servers: ['192.0.2.3'],
        timeout: 1000,
        attempts: 2,
        threshold: 70
      }
    ];
    LinkMonitors.find.mockImplementation(filter => ({
      lean: async () => allMonitors.filter(monitor =>
        monitor.org.toString() === filter.org.toString() &&
        filter._id.$in.some(id => id === monitor._id.toString() ||
          id.toString() === monitor._id.toString())
      )
    }));

    const result = await sync(objectId(), org, device);

    expect(LinkMonitors.find).toHaveBeenCalledWith({
      _id: { $in: [icmpId.toString(), httpId.toString(), unusedId.toString()] },
      org
    });
    expect(result).toEqual({
      requests: [
        {
          entity: 'agent',
          message: 'add-link-monitor',
          params: {
            id: icmpId.toString(),
            icmp: {
              servers: ['192.0.2.1'],
              timeout: 1000,
              attempts: 2,
              threshold: 70
            }
          }
        },
        {
          entity: 'agent',
          message: 'add-link-monitor',
          params: {
            id: httpId.toString(),
            http: {
              urls: ['https://example.test'],
              timeout: 2000,
              attempts: 3,
              threshold: 80
            }
          }
        }
      ],
      completeCbData: [],
      callComplete: false
    });
  });

  test.each(['6.3.9', '5.9.9'])(
    'omits all requests for unsupported agent version %s',
    async version => {
      const result = await sync(objectId(), org, {
        versions: { agent: version },
        interfaces: [makeInterface({ linkMonitor: objectId() })]
      });
      expect(result.requests).toEqual([]);
      expect(LinkMonitors.find).not.toHaveBeenCalled();
    }
  );

  test('loads interface and version data when the sync caller has no device fields', async () => {
    const monitorId = objectId();
    const monitor = {
      _id: monitorId,
      org,
      type: 'icmp',
      servers: [],
      timeout: 1,
      attempts: 1,
      threshold: 1
    };
    devices.findOne.mockReturnValue({
      lean: async () => ({
        versions: { agent: '6.4.0' },
        interfaces: [makeInterface({ linkMonitor: monitorId })]
      })
    });
    LinkMonitors.find.mockReturnValue({ lean: async () => [monitor] });

    const result = await sync(objectId(), org);

    expect(result.requests).toHaveLength(1);
    expect(devices.findOne).toHaveBeenCalledWith(
      expect.any(Object),
      { interfaces: 1, versions: 1 }
    );
  });
});

describe('link monitor CRUD device propagation', () => {
  const org = objectId();
  const user = { username: 'operator' };
  const monitorId = objectId();
  const queueAddJob = deviceQueueFactory.addJob;
  const getOrgList = () => [org];

  beforeEach(() => {
    jest.clearAllMocks();
    getAccessTokenOrgList.mockImplementation(getOrgList);
    queueAddJob.mockResolvedValue({ id: 123 });
  });

  test('update queues one modify request for each org-scoped referencing device', async () => {
    const devicesInOrg = [
      {
        _id: objectId(),
        machineId: 'machine-1',
        hostname: 'edge-1'
      },
      {
        _id: objectId(),
        machineId: 'machine-2',
        hostname: 'edge-2'
      }
    ];
    devices.find.mockResolvedValue(devicesInOrg);
    const monitor = {
      _id: monitorId,
      type: 'icmp',
      servers: ['192.0.2.5'],
      timeout: 1000,
      attempts: 2,
      threshold: 60
    };
    LinkMonitors.findOneAndUpdate.mockResolvedValue(monitor);

    const result = await LinkMonitorsService.linkmonitorsIdPUT(
      {
        id: monitorId,
        org,
        name: 'wan',
        type: 'icmp',
        servers: ['192.0.2.5'],
        timeout: 1000,
        attempts: 2,
        threshold: 60
      },
      { user }
    );

    expect(result.code).toBe(200);
    expect(devices.find).toHaveBeenCalledWith({
      org,
      interfaces: {
        $elemMatch: { type: 'WAN', isAssigned: true, linkMonitor: monitorId }
      }
    }, { _id: 1, machineId: 1, hostname: 1 });
    expect(queueAddJob).toHaveBeenCalledTimes(2);
    expect(queueAddJob).toHaveBeenCalledWith(
      'machine-1',
      'operator',
      org,
      {
        title: 'Modify link monitor for device edge-1',
        tasks: [{
          entity: 'agent',
          message: 'modify-link-monitor',
          params: {
            id: monitorId.toString(),
            icmp: {
              servers: ['192.0.2.5'],
              timeout: 1000,
              attempts: 2,
              threshold: 60
            }
          }
        }]
      },
      expect.objectContaining({ method: 'linkmonitors' }),
      { priority: 'normal', attempts: 1, removeOnComplete: false }
    );
  });

  test('delete queues remove requests only for devices found in the authorized org', async () => {
    devices.find.mockResolvedValue([
      { _id: objectId(), machineId: 'machine-1', hostname: 'edge-1' }
    ]);
    LinkMonitors.deleteOne.mockResolvedValue({ deletedCount: 1 });

    const result = await LinkMonitorsService.linkmonitorsIdDELETE({ id: monitorId, org }, { user });

    expect(result.code).toBe(204);
    expect(devices.find.mock.calls[0][0]).toEqual(expect.objectContaining({ org }));
    expect(queueAddJob).toHaveBeenCalledTimes(1);
    expect(queueAddJob.mock.calls[0][3].tasks).toEqual([{
      entity: 'agent',
      message: 'remove-link-monitor',
      params: { id: monitorId.toString() }
    }]);
  });

  describe('device modification link monitor tasks', () => {
    const org = objectId();
    const user = { username: 'operator' };

    beforeEach(() => {
      jest.clearAllMocks();
    });

    const runModify = async (newIfc, oldIfc, version = '6.4.0') => {
      const ifcId = objectId();
      const device = {
        _id: objectId(),
        machineId: 'machine-1',
        hostname: 'edge-1',
        versions: { agent: version },
        interfaces: [makeInterface({ ...oldIfc, _id: ifcId })]
      };
      const newDevice = {
        ...device,
        interfaces: [makeInterface({ ...newIfc, _id: ifcId })]
      };
      const transformed = ifc => transformInterfaces(
        [ifc],
        { helloInterval: 10, deadInterval: 40 },
        version
      )[0];
      const modifiedInterface = {
        ...transformed(newDevice.interfaces[0]),
        _id: ifcId
      };
      return queueModifyDeviceJob(
        device,
        newDevice,
        { modify_interfaces: { interfaces: [modifiedInterface] } },
        user,
        org,
        new Set(),
        new Set(),
        []
      );
    };

    const getQueuedTasks = () => {
      const calls = deviceQueueFactory.addJob.mock.calls;
      const job = calls[calls.length - 1]?.[3];
      return job?.tasks.flatMap(task =>
        task.message === 'aggregated' ? task.params.requests : [task]
      ) || [];
    };

    test('binding a WAN interface adds its monitor in the modify job', async () => {
      const monitorId = objectId();
      LinkMonitors.find.mockReturnValue({
        lean: async () => [{
          _id: monitorId,
          type: 'icmp',
          servers: ['192.0.2.1'],
          timeout: 1000,
          attempts: 2,
          threshold: 70
        }]
      });

      await runModify(
        { linkMonitor: monitorId, monitorInternet: false },
        { monitorInternet: false }
      );

      expect(getQueuedTasks().some(task => task.message === 'modify-interface')).toBe(true);
      expect(getQueuedTasks()).toContainEqual({
        entity: 'agent',
        message: 'add-link-monitor',
        params: {
          id: monitorId.toString(),
          icmp: {
            servers: ['192.0.2.1'],
            timeout: 1000,
            attempts: 2,
            threshold: 70
          }
        }
      });
    });

    test('removing a binding sends remove without a false monitorInternet parameter', async () => {
      const monitorId = objectId();

      await runModify(
        { monitorInternet: false },
        { linkMonitor: monitorId, monitorInternet: false }
      );

      expect(getQueuedTasks()).toContainEqual({
        entity: 'agent',
        message: 'remove-link-monitor',
        params: { id: monitorId.toString() }
      });
      const interfaceTask = getQueuedTasks().find(task => task.message === 'modify-interface');
      expect(interfaceTask.params).not.toHaveProperty('monitorInternet');
    });

    test('switching monitors adds the new monitor and removes the old one', async () => {
      const oldId = objectId();
      const newId = objectId();
      LinkMonitors.find.mockReturnValue({
        lean: async () => [{
          _id: newId,
          type: 'http',
          urls: ['https://example.test'],
          timeout: 2000,
          attempts: 3,
          threshold: 80
        }]
      });

      await runModify({ linkMonitor: newId }, { linkMonitor: oldId });

      expect(getQueuedTasks().map(task => task.message)).toEqual([
        'modify-interface', 'add-link-monitor', 'remove-link-monitor'
      ]);
      expect(getQueuedTasks()[1].params.id).toBe(newId.toString());
      expect(getQueuedTasks()[2].params.id).toBe(oldId.toString());
    });

    test('unchanged bindings and unsupported agent versions emit no monitor tasks', async () => {
      const monitorId = objectId();
      await runModify({ linkMonitor: monitorId }, { linkMonitor: monitorId });
      expect(getQueuedTasks().filter(task => task.message.includes('link-monitor'))).toEqual([]);
      expect(LinkMonitors.find).not.toHaveBeenCalled();

      LinkMonitors.find.mockClear();
      await runModify({ linkMonitor: objectId() }, { monitorInternet: false }, '6.3.9');
      expect(getQueuedTasks().filter(task => task.message.includes('link-monitor'))).toEqual([]);
      expect(LinkMonitors.find).not.toHaveBeenCalled();
    });

    test('missing interface arrays and missing monitor documents are tolerated', async () => {
      expect(await buildDeviceLinkMonitorTasks(undefined, undefined, org)).toEqual([]);
      const monitorId = objectId();
      LinkMonitors.find.mockReturnValue({ lean: async () => [] });

      expect(await buildDeviceLinkMonitorTasks(
        [makeInterface({ linkMonitor: monitorId })],
        [],
        org
      )).toEqual([]);
    });
  });

  test('HTTP updates queue the HTTP-specific monitor configuration', async () => {
    devices.find.mockResolvedValue([
      { _id: objectId(), machineId: 'machine-http', hostname: 'edge-http' }
    ]);
    LinkMonitors.findOneAndUpdate.mockResolvedValue({
      _id: monitorId,
      type: 'http',
      urls: ['https://example.test'],
      timeout: 2000,
      attempts: 3,
      threshold: 80
    });

    await LinkMonitorsService.linkmonitorsIdPUT(
      {
        id: monitorId,
        org,
        name: 'web',
        type: 'http',
        urls: ['https://example.test'],
        timeout: 2000,
        attempts: 3,
        threshold: 80
      },
      { user }
    );

    expect(queueAddJob.mock.calls[0][3].tasks).toEqual([{
      entity: 'agent',
      message: 'modify-link-monitor',
      params: {
        id: monitorId.toString(),
        http: {
          urls: ['https://example.test'],
          timeout: 2000,
          attempts: 3,
          threshold: 80
        }
      }
    }]);
  });

  test('create does not queue a device job', async () => {
    LinkMonitors.countDocuments.mockResolvedValue(0);
    LinkMonitors.create.mockResolvedValue({ _id: monitorId, name: 'wan', type: 'icmp' });

    const result = await LinkMonitorsService.linkmonitorsPOST(
      { org, name: 'wan', type: 'icmp' },
      { user }
    );

    expect(result.code).toBe(201);
    expect(devices.find).not.toHaveBeenCalled();
    expect(queueAddJob).not.toHaveBeenCalled();
  });

  test('returns a service error when a device job cannot be queued', async () => {
    devices.find.mockResolvedValue([
      { _id: objectId(), machineId: 'machine-1', hostname: 'edge-1' }
    ]);
    LinkMonitors.deleteOne.mockResolvedValue({ deletedCount: 1 });
    queueAddJob.mockRejectedValue(new Error('queue unavailable'));

    const result = await LinkMonitorsService.linkmonitorsIdDELETE({ id: monitorId, org }, { user });

    expect(result).toEqual({ error: 'queue unavailable', code: 500, data: {} });
  });
});

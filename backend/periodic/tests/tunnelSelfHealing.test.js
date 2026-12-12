const { createTask, evaluateObservation } = require('../tunnelSelfHealing');

const fixture = (overrides = {}, options = {}) => {
  const endpoints = ['a', 'b'].map(machineId => ({
    _id: machineId, machineId, name: machineId, isConnected: true
  }));
  const tunnel = {
    _id: 'tunnel',
    num: 7,
    isActive: true,
    org: { _id: 'org' },
    encryptionMethod: 'psk',
    tunnelKeys: { key1: 'secret', key2: 'secret', key3: 'secret', key4: 'secret' },
    deviceA: endpoints[0],
    deviceB: endpoints[1],
    deviceAconf: true,
    deviceBconf: true,
    ...overrides
  };
  const tunnelStatus = { a: { status: 'down' }, b: { status: 'down' } };
  const routerStatus = { a: { state: 'running' }, b: { state: 'running' } };
  const query = {
    populate: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    cursor: jest.fn().mockReturnValue([tunnel])
  };
  let time = 0;
  const deps = {
    periodic: { registerTask: jest.fn(), startTask: jest.fn() },
    ha: { runIfActive: jest.fn(fn => fn()) },
    tunnels: { find: jest.fn().mockReturnValue(query) },
    devices: { findById: jest.fn(id => endpoints.find(endpoint => endpoint._id === id)) },
    deviceStatus: {
      getTunnelStatus: jest.fn(id => tunnelStatus[id]),
      getDeviceStatus: jest.fn(id => routerStatus[id])
    },
    activatePendingTunnelsOfDevice: jest.fn(),
    sendAddTunnelsJobs: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]),
    startRouter: jest.fn().mockResolvedValue({ ids: ['job'] }),
    getJobById: jest.fn().mockResolvedValue({ _state: 'complete' }),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    now: () => time
  };
  const task = createTask(deps, {
    enabled: true,
    interval: 60000,
    failureThreshold: 3,
    cooldown: 300000,
    maxAttempts: 2,
    allowAgentRestart: false,
    allowlist: '',
    ...options
  });
  task.start();
  const tick = async (times = 1) => {
    const callback = deps.periodic.registerTask.mock.calls[0][1];
    for (let i = 0; i < times; i++) await callback();
  };
  return {
    ...deps,
    task,
    tunnel,
    tunnelStatus,
    routerStatus,
    tick,
    advance: duration => { time += duration; }
  };
};

test('starts only when enabled and scans supported active tunnels through HA', async () => {
  const disabled = fixture({}, { enabled: false });
  expect(disabled.periodic.registerTask).not.toHaveBeenCalled();
  const f = fixture();
  f.task.start();
  expect(f.periodic.registerTask).toHaveBeenCalledTimes(1);
  expect(f.periodic.registerTask).toHaveBeenCalledWith(
    'tunnel_self_healing', expect.any(Function), 60000);
  f.ha.runIfActive.mockImplementation(() => {});
  await f.tick();
  expect(f.tunnels.find).not.toHaveBeenCalled();
  f.ha.runIfActive.mockImplementation(fn => fn());
  await f.tick();
  expect(f.tunnels.find).toHaveBeenCalledWith({
    isActive: true, peer: null
  });
  expect(f.deviceStatus.getTunnelStatus.mock.calls).toEqual([['a', 7], ['b', 7]]);
});

test('debounces the first two failures and resyncs a configured tunnel on the third', async () => {
  const f = fixture();
  await f.tick(2);
  expect(f.sendAddTunnelsJobs).not.toHaveBeenCalled();
  await f.tick();
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(1);
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledWith([
    expect.objectContaining({ _id: 'tunnel' })
  ], 'system', true);
});

test('a healthy observation resets the entire recovery state', async () => {
  const up = { isConnected: true, status: 'running', tunnelStatus: 'up' };
  const previous = { failures: 3, attempts: 2, restartAttempted: true, lastAttemptAt: 1 };
  expect(evaluateObservation(previous, [up, up], 3).state).toEqual({});
  const f = fixture({}, { maxAttempts: 1 });
  await f.tick(3);
  f.tunnelStatus.a.status = f.tunnelStatus.b.status = 'up';
  await f.tick();
  f.tunnelStatus.a.status = 'down';
  await f.tick(2);
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(1);
  await f.tick();
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(2);
});

test.each(['stopped', 'database-disconnected'])(
  '%s endpoint blocks every action and interrupts the debounce', async state => {
    const f = fixture({ isPending: true }, { allowAgentRestart: true });
    await f.tick(2);
    if (state === 'stopped') f.routerStatus.a.state = 'stopped';
    if (state === 'database-disconnected') f.tunnel.deviceA.isConnected = false;
    await f.tick(4);
    expect(f.activatePendingTunnelsOfDevice).not.toHaveBeenCalled();
    expect(f.sendAddTunnelsJobs).not.toHaveBeenCalled();
    expect(f.startRouter).not.toHaveBeenCalled();
    expect(f.logger.warn).toHaveBeenCalledWith('Tunnel recovery blocked', {
      params: expect.objectContaining({ reason: 'endpoint-unavailable' })
    });
    f.routerStatus.a.state = 'running';
    f.tunnel.deviceA.isConnected = true;
    await f.tick(2);
    expect(f.activatePendingTunnelsOfDevice).not.toHaveBeenCalled();
  });

test('a pending tunnel invokes the pending primitive once on each endpoint', async () => {
  const f = fixture({ isPending: true, deviceBconf: false });
  await f.tick(3);
  f.advance(300000);
  await f.tick(4);
  expect(f.activatePendingTunnelsOfDevice.mock.calls).toEqual([
    [f.tunnel.deviceA], [f.tunnel.deviceB]
  ]);
  expect(f.sendAddTunnelsJobs).not.toHaveBeenCalled();
});

test('a pending tunnel can be activated while telemetry is still missing', async () => {
  const f = fixture({ isPending: true });
  f.tunnelStatus.a = null;
  await f.tick(3);
  expect(f.activatePendingTunnelsOfDevice.mock.calls).toEqual([
    [f.tunnel.deviceA], [f.tunnel.deviceB]
  ]);
});

test('pending release rechecks endpoint safety before invoking the second endpoint', async () => {
  const f = fixture({ isPending: true });
  f.activatePendingTunnelsOfDevice.mockImplementationOnce(() => {
    f.routerStatus.a.state = 'stopped';
  });
  await f.tick(3);
  expect(f.activatePendingTunnelsOfDevice.mock.calls).toEqual([[f.tunnel.deviceA]]);
});

test('a false configuration flag prioritizes add-tunnel over restarting', async () => {
  const f = fixture({ deviceAconf: false }, { allowAgentRestart: true });
  await f.tick(3);
  f.advance(300000);
  await f.tick(3);
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(2);
  expect(f.startRouter).not.toHaveBeenCalled();
});

test('the allowlist excludes other tunnel numbers', async () => {
  const f = fixture({}, { allowlist: '17, 70' });
  await f.tick(3);
  expect(f.deviceStatus.getTunnelStatus).not.toHaveBeenCalled();
  expect(f.sendAddTunnelsJobs).not.toHaveBeenCalled();
});

test('cooldown and maximum attempts bound resync and report exhaustion once', async () => {
  const f = fixture({}, { allowlist: ' 5, 7 ' });
  await f.tick(3);
  f.advance(299999);
  await f.tick(5);
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(1);
  f.advance(1);
  await f.tick();
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(2);
  f.advance(300000);
  await f.tick(6);
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(2);
  expect(f.startRouter).not.toHaveBeenCalled();
  expect(f.logger.warn).toHaveBeenCalledTimes(1);
  expect(f.logger.warn).toHaveBeenCalledWith('Tunnel recovery exhausted', {
    params: expect.objectContaining({ attempt: 2, reason: 'attempt-limit' })
  });
});

test.each([['up', 'b'], ['down', 'a']])(
  'restart selects exactly one down endpoint when A is %s', async (statusA, target) => {
    const f = fixture({}, { allowAgentRestart: true, maxAttempts: 4 });
    f.tunnelStatus.a.status = statusA;
    await f.tick(3);
    expect(f.startRouter).not.toHaveBeenCalled();
    f.advance(300000);
    await f.tick(2);
    expect(f.startRouter).not.toHaveBeenCalled();
    await f.tick();
    expect(f.startRouter.mock.calls).toEqual([
      [[f.tunnel[target === 'a' ? 'deviceA' : 'deviceB']], { username: 'system' }, { org: 'org' }]
    ]);
    f.advance(300000);
    await f.tick(3);
    expect(f.startRouter).toHaveBeenCalledTimes(1);
  });

test('restart waits until queued add-tunnel jobs finish', async () => {
  const f = fixture({}, { allowAgentRestart: true });
  f.getJobById.mockResolvedValue({ _state: 'active' });
  await f.tick(3);
  f.advance(300000);
  await f.tick(3);
  expect(f.getJobById).toHaveBeenCalled();
  expect(f.startRouter).not.toHaveBeenCalled();
});

test('a stop during the restart lookup blocks the restart', async () => {
  const f = fixture({}, { allowAgentRestart: true });
  await f.tick(3);
  f.advance(300000);
  f.devices.findById.mockImplementationOnce(() => {
    f.routerStatus.b.state = 'stopped';
    return f.tunnel.deviceA;
  });
  await f.tick(3);
  expect(f.startRouter).not.toHaveBeenCalled();
});

test('missing PSK material blocks recovery without logging any keys', async () => {
  const f = fixture({ tunnelKeys: { key1: 'secret' } });
  await f.tick(3);
  expect(f.sendAddTunnelsJobs).not.toHaveBeenCalled();
  expect(f.logger.warn).toHaveBeenCalledWith('Tunnel recovery blocked', {
    params: expect.objectContaining({ reason: 'missing-existing-tunnel-keys' })
  });
  expect(JSON.stringify(f.logger.warn.mock.calls)).not.toContain('secret');
});

test('failed add dispatch is counted and does not trigger restart', async () => {
  const f = fixture({}, { allowAgentRestart: true });
  f.sendAddTunnelsJobs.mockResolvedValueOnce([]);
  await f.tick(3);
  expect(f.logger.error).toHaveBeenCalledWith('Tunnel recovery action failed', {
    params: expect.objectContaining({ action: 'add-tunnel', attempt: 1 })
  });
  f.advance(300000);
  await f.tick(3);
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(2);
  expect(f.startRouter).not.toHaveBeenCalled();
});

test('overlapping ticks cannot dispatch another recovery while a scan is in flight', async () => {
  const f = fixture({}, { failureThreshold: 1, cooldown: 0 });
  let completeDispatch;
  f.sendAddTunnelsJobs.mockImplementationOnce(() => new Promise(resolve => {
    completeDispatch = resolve;
  }));
  const inFlight = f.tick();
  await f.tick();
  expect(f.tunnels.find).toHaveBeenCalledTimes(1);
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(1);
  completeDispatch([{ id: 1 }, { id: 2 }]);
  await inFlight;
  await f.tick();
  expect(f.sendAddTunnelsJobs).toHaveBeenCalledTimes(2);
});

/** @jest-environment node */
'use strict';

const EventEmitter = require('events');

jest.mock('../mongoConns', () => {
  throw new Error('Real mongoConns must never be loaded in offline bin/www tests');
});
jest.mock('../logging/logging', () => () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}));
jest.mock('../expressserver', () => {
  return jest.fn(() => ({
    startupPromise: Promise.resolve(),
    close: jest.fn(async () => {})
  }));
});

const wwwModule = require('../bin/www');

function createMockProcess () {
  const proc = new EventEmitter();
  proc.exit = jest.fn();
  return proc;
}

function createMockLogger () {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
  };
}

function createMockConfigs () {
  const values = {
    httpPort: 3000,
    httpsPort: 3443
  };
  return {
    get: jest.fn((key) => values[key])
  };
}

describe('bin/www one-shot signal shutdown, time budget, and startup failure handling', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('normal SIGTERM drains ExpressServer once and exits with code 0', async () => {
    expect(typeof wwwModule.createServerLifecycle).toBe('function');

    let resolveClose;
    const closeSpy = jest.fn(() => new Promise((resolve) => {
      resolveClose = () => resolve({
        closed: true,
        relayStopResult: {
          stopped: true,
          drained: true,
          timedOut: false,
          hadInFlight: true,
          inFlight: false
        }
      });
    }));

    class FakeExpressServer {
      constructor (httpPort, httpsPort, openapiYaml) {
        this.httpPort = httpPort;
        this.httpsPort = httpsPort;
        this.openapiYaml = openapiYaml;
        this.startupPromise = Promise.resolve();
        this.close = closeSpy;
      }
    }

    const proc = createMockProcess();
    const logger = createMockLogger();
    const configs = createMockConfigs();

    const lifecycle = wwwModule.createServerLifecycle({
      ExpressServerClass: FakeExpressServer,
      configsObj: configs,
      loggerObj: logger,
      processObj: proc,
      shutdownTimeoutMs: 5000,
      relayDrainTimeoutMs: 3000
    });

    await lifecycle.start();
    expect(proc.listenerCount('SIGINT')).toBe(1);
    expect(proc.listenerCount('SIGTERM')).toBe(1);

    proc.emit('SIGTERM');
    await Promise.resolve();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith({ drainTimeoutMs: 3000 });
    expect(proc.exit).not.toHaveBeenCalled();

    resolveClose();
    await lifecycle.getShutdownPromise();

    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(0);
    expect(proc.listenerCount('SIGINT')).toBe(0);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test(
    'signal twice (SIGTERM + SIGTERM and SIGINT + SIGTERM) executes one-shot shutdown ' +
    'with zero duplicate close calls',
    async () => {
      expect(typeof wwwModule.createServerLifecycle).toBe('function');

      let resolveClose;
      const closeSpy = jest.fn(() => new Promise((resolve) => {
        resolveClose = () => resolve({
          closed: true,
          relayStopResult: {
            stopped: true,
            drained: true,
            timedOut: false,
            hadInFlight: true,
            inFlight: false
          }
        });
      }));

      class FakeExpressServer {
        constructor () {
          this.startupPromise = Promise.resolve();
          this.close = closeSpy;
        }
      }

      const proc = createMockProcess();
      const logger = createMockLogger();
      const configs = createMockConfigs();

      const lifecycle = wwwModule.createServerLifecycle({
        ExpressServerClass: FakeExpressServer,
        configsObj: configs,
        loggerObj: logger,
        processObj: proc,
        shutdownTimeoutMs: 5000,
        relayDrainTimeoutMs: 3000
      });

      await lifecycle.start();

      // Emit SIGTERM twice, then SIGINT while drain is still in progress
      proc.emit('SIGTERM');
      proc.emit('SIGTERM');
      proc.emit('SIGINT');
      await Promise.resolve();

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(proc.exit).not.toHaveBeenCalled();

      resolveClose();
      await lifecycle.getShutdownPromise();

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledWith(0);
      expect(jest.getTimerCount()).toBe(0);
    });

  test(
    'startup failure calls ExpressServer.close once, ignores concurrent signal, and exits 1',
    async () => {
      expect(typeof wwwModule.createServerLifecycle).toBe('function');

      let rejectStartup;
      let resolveClose;
      const closeSpy = jest.fn(() => new Promise((resolve) => {
        resolveClose = () => resolve({
          closed: true,
          relayStopResult: {
            stopped: true,
            drained: true,
            timedOut: false,
            hadInFlight: false,
            inFlight: false
          }
        });
      }));

      class FakeExpressServer {
        constructor () {
          this.startupPromise = new Promise((_resolve, reject) => {
            rejectStartup = reject;
          });
          this.close = closeSpy;
        }
      }

      const proc = createMockProcess();
      const logger = createMockLogger();
      const configs = createMockConfigs();

      const lifecycle = wwwModule.createServerLifecycle({
        ExpressServerClass: FakeExpressServer,
        configsObj: configs,
        loggerObj: logger,
        processObj: proc,
        shutdownTimeoutMs: 5000,
        relayDrainTimeoutMs: 3000
      });

      const startPromise = lifecycle.start();
      rejectStartup(new Error('durable compatibility check failed'));

      // Flush microtasks so catch handler enters shutdown and calls close()
      await Promise.resolve();
      await Promise.resolve();

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(proc.exit).not.toHaveBeenCalled();

      // Duplicate signal during startup-failure cleanup must NOT duplicate close or alter exit code
      proc.emit('SIGTERM');
      expect(closeSpy).toHaveBeenCalledTimes(1);

      resolveClose();
      await startPromise;

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

  test('synchronous ExpressServer constructor failure exits 1 without throwing', async () => {
    expect(typeof wwwModule.createServerLifecycle).toBe('function');

    class ThrowingExpressServer {
      constructor () {
        throw new Error('openapi.yaml missing');
      }
    }

    const proc = createMockProcess();
    const logger = createMockLogger();
    const configs = createMockConfigs();

    const lifecycle = wwwModule.createServerLifecycle({
      ExpressServerClass: ThrowingExpressServer,
      configsObj: configs,
      loggerObj: logger,
      processObj: proc,
      shutdownTimeoutMs: 5000,
      relayDrainTimeoutMs: 3000
    });

    await lifecycle.start();

    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalled();
    expect(proc.listenerCount('SIGINT')).toBe(0);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });

  test('signal shutdown exceeding shutdown time budget forces non-zero exit 1 once', async () => {
    expect(typeof wwwModule.createServerLifecycle).toBe('function');

    // Never-resolving close simulates hung teardown exceeding budget
    const closeSpy = jest.fn(() => new Promise(() => {}));

    class FakeExpressServer {
      constructor () {
        this.startupPromise = Promise.resolve();
        this.close = closeSpy;
      }
    }

    const proc = createMockProcess();
    const logger = createMockLogger();
    const configs = createMockConfigs();

    const lifecycle = wwwModule.createServerLifecycle({
      ExpressServerClass: FakeExpressServer,
      configsObj: configs,
      loggerObj: logger,
      processObj: proc,
      shutdownTimeoutMs: 2000,
      relayDrainTimeoutMs: 1500
    });

    await lifecycle.start();
    proc.emit('SIGINT');
    await Promise.resolve();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(proc.exit).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1999);
    expect(proc.exit).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    await lifecycle.getShutdownPromise();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalled();
  });

  test(
    'signal shutdown exits 1 when relay drain times out and reports stopped: false',
    async () => {
      expect(typeof wwwModule.createServerLifecycle).toBe('function');

      const closeSpy = jest.fn(async () => ({
        closed: true,
        relayStopResult: {
          stopped: false,
          drained: false,
          timedOut: true,
          hadInFlight: true,
          inFlight: true
        }
      }));

      class FakeExpressServer {
        constructor () {
          this.startupPromise = Promise.resolve();
          this.close = closeSpy;
        }
      }

      const proc = createMockProcess();
      const logger = createMockLogger();
      const configs = createMockConfigs();

      const lifecycle = wwwModule.createServerLifecycle({
        ExpressServerClass: FakeExpressServer,
        configsObj: configs,
        loggerObj: logger,
        processObj: proc,
        shutdownTimeoutMs: 5000,
        relayDrainTimeoutMs: 1000
      });

      await lifecycle.start();
      proc.emit('SIGTERM');
      await lifecycle.getShutdownPromise();

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledWith(1);
      expect(logger.warn).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

  test('signal shutdown exits 1 if ExpressServer.close throws', async () => {
    expect(typeof wwwModule.createServerLifecycle).toBe('function');

    const closeSpy = jest.fn(async () => {
      throw new Error('socket teardown failed');
    });

    class FakeExpressServer {
      constructor () {
        this.startupPromise = Promise.resolve();
        this.close = closeSpy;
      }
    }

    const proc = createMockProcess();
    const logger = createMockLogger();
    const configs = createMockConfigs();

    const lifecycle = wwwModule.createServerLifecycle({
      ExpressServerClass: FakeExpressServer,
      configsObj: configs,
      loggerObj: logger,
      processObj: proc,
      shutdownTimeoutMs: 5000,
      relayDrainTimeoutMs: 1000
    });

    await lifecycle.start();
    proc.emit('SIGTERM');
    await lifecycle.getShutdownPromise();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalled();
  });

  test('production configs.js keeps all broker cutover and relay flags OFF by default', () => {
    const savedFence = process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
    const savedRelay = process.env.BROKER_OUTBOX_RELAY_ENABLED;
    const savedGuard = process.env.BROKER_CUTOVER_GUARD_ENABLED;
    delete process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
    delete process.env.BROKER_OUTBOX_RELAY_ENABLED;
    delete process.env.BROKER_CUTOVER_GUARD_ENABLED;

    try {
      jest.isolateModules(() => {
        const realConfigs = require('../configs')();
        expect(realConfigs.get('brokerPreDispatchFenceEnabled', 'boolean')).toBe(false);
        expect(realConfigs.get('brokerOutboxRelayEnabled', 'boolean')).toBe(false);
        expect(realConfigs.get('brokerCutoverGuardEnabled', 'boolean')).toBe(false);
      });
    } finally {
      if (savedFence !== undefined) process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED = savedFence;
      if (savedRelay !== undefined) process.env.BROKER_OUTBOX_RELAY_ENABLED = savedRelay;
      if (savedGuard !== undefined) process.env.BROKER_CUTOVER_GUARD_ENABLED = savedGuard;
    }
  });
});

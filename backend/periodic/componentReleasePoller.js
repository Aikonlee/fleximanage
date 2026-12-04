'use strict';

const path = require('path');

const RELEASE_VERIFIER_DIR = path.join(__dirname, '../deviceLogic/component-release');
const RELEASE_VERIFIER_OPTIONS = Object.freeze({
  verifierPath: path.join(RELEASE_VERIFIER_DIR, 'verify_component.py'),
  keyringPath: path.join(RELEASE_VERIFIER_DIR, 'pinned-release-key.gpg'),
  pythonPath: '/usr/bin/python3'
});

// Release observations are intentionally a developer-facing dry run: they never
// authorize a device job and never modify the whole-device upgrade path.
const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;

class ComponentReleasePoller {
  constructor (options = {}) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.poll = options.poll ?? (options => {
      const { pollOnce } = require('../deviceLogic/ComponentReleasePoller');
      return pollOnce(options);
    });
    this.logger = options.logger;
    this.handle = null;
    this.running = false;
  }

  start () {
    if (process.env.COMPONENT_RELEASE_POLL_ENABLED !== 'true') return false;

    if (this.handle != null) {
      this.logger.warn('Component release polling already running');
      return true;
    }

    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 1000) {
      throw new Error('Invalid component release poll interval');
    }

    this.logger ??= require('../logging/logging')({ module: module.filename, type: 'periodic' });
    this.handle = setInterval(async () => {
      if (this.running) {
        this.logger.warn(
          'Skipping component release poll while the previous poll is still running'
        );
        return;
      }
      this.running = true;
      try {
        const result = await this.poll(RELEASE_VERIFIER_OPTIONS);
        this.logger.info('Component release observation refreshed', { params: result });
      } catch (error) {
        this.logger.error('Component release observation refresh failed', {
          params: { message: error.message }
        });
      } finally {
        this.running = false;
      }
    }, this.intervalMs);

    this.logger.info('Component release polling enabled', {
      params: { enabled: true, intervalMs: this.intervalMs }
    });
    return true;
  }

  stop () {
    if (this.handle != null) clearInterval(this.handle);
    this.handle = null;
  }
}

let poller;
module.exports = function getComponentReleasePoller () {
  poller ??= new ComponentReleasePoller();
  return poller;
};
module.exports.ComponentReleasePoller = ComponentReleasePoller;

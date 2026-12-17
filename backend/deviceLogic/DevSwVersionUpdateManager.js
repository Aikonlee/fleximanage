// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2020  flexiWAN Ltd.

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

const { isDeepStrictEqual } = require('node:util');
const fetchUtils = require('../utils/fetchUtils');
const logger = require('../logging/logging')({ module: module.filename, type: 'periodic' });
const notificationsMgr = require('../notifications/notifications')();
const deviceSwVersion = require('../models/deviceSwVersions');
const { devices } = require('../models/devices');
const { isSemVer, isVersionGreaterEquals, verifyAgentVersion } = require('../versioning');
const configs = require('../configs')();

// A stable ID makes concurrent first inserts compete for the same document.
const initialTargetId = '000000000000000000000001';

const isDeviceVersion = version =>
  typeof version === 'string' && isSemVer(version) && version.split('.').length === 3;

/***
 * This class serves as the software update manager, responsible for
 * polling our package repository for new software versions, and take
 * the necessary actions when a new version is released.
 ***/
class SwVersionUpdateManager {
  /**
     * Creates a SwVersionUpdateManager instance
     * @param  {Object} versions the versions of a device and its sub components
     * @param  {Object} deadline the last date to install the new release
     */
  constructor () {
    this.swRepoUri = configs.get('SwRepositoryUrl');
    this.notificationEmailUri = configs.get('SwVersionUpdateUrl');

    this.getLatestSwVersions = this.getLatestSwVersions.bind(this);
    this.notifyUsers = this.notifyUsers.bind(this);
    this.getVersionUpDeadline = this.getVersionUpDeadline.bind(this);
    this.updateSwLatestVersions = this.updateSwLatestVersions.bind(this);
    this.getLatestDevSwVersion = this.getLatestDevSwVersion.bind(this);
  }

  /**
   * A static singleton that creates a SwVersionUpdateManager.
   *
   * @static
   * @return {Promise} an instance of SwVersionUpdateManager class
   */
  static getSwVerUpdateManagerInstance () {
    if (deviceUpdater) return deviceUpdater;
    deviceUpdater = new SwVersionUpdateManager();
    return deviceUpdater;
  }

  /**
     * Notify users whose devices are eligible for a new software release.
     * @async
     * @param  {Object} versions the versions of the device and its sub-component
     * @return {void}
     */
  async notifyUsers (versions) {
    const target = versions?.device;
    if (!isDeviceVersion(target)) {
      logger.error('Skipping upgrade notifications for an invalid target device version');
      return;
    }

    const notifications = [];
    try {
      // Generate notification for each organization.
      // Group candidate devices
      // by the organizations they belong to.
      const orgDevicesList = await devices.aggregate([
        { $match: { 'versions.device': { $ne: target } } },
        {
          $group: {
            _id: '$org',
            devices: {
              $push: { _id: '$_id', name: '$name', version: '$versions.device' }
            }
          }
        }
      ]);

      for (const orgDevices of orgDevicesList) {
        for (const device of orgDevices.devices) {
          if (!isDeviceVersion(device.version) ||
              isVersionGreaterEquals(device.version, target)) continue;

          notifications.push({
            org: orgDevices._id,
            title: 'Device upgrade',
            details: `The device ${device.name} requires an upgrade to version ${target}`,
            targets: {
              deviceId: device._id,
              tunnelId: null,
              interfaceId: null
            },
            eventType: 'Software update',
            resolved: true,
            isInfo: true
          });
        }
      }
      if (notifications.length > 0) await notificationsMgr.sendNotifications(notifications);
    } catch (err) {
      logger.error('Failed to send upgrade notifications');
    }
  }

  /**
     * Updates with the new device version and release deadline.
     * Notifies the users if required.
     * @async
     * @param  {Object} currentVersions the stored release document, if present
     * @param  {Object} newVersions     the validated repository release
     * @return {void}
     */
  async updateSwLatestVersions (currentVersions, newVersions, options = {}) {
    const { versions, deadline } = newVersions;
    const currentDeadline = currentVersions?.versionDeadline;
    const now = new Date();
    const pendingDeadline = options.componentOnly === true
      ? deadline
      : currentDeadline instanceof Date &&
        currentDeadline >= now && currentDeadline <= deadline
        ? currentDeadline
        : deadline;
    const target = { versions, versionDeadline: pendingDeadline };

    try {
      if (currentVersions) {
        const updated = await deviceSwVersion.findOneAndUpdate(
          { _id: currentVersions._id, 'versions.device': currentVersions.versions.device },
          { $set: target },
          { upsert: false, new: true }
        );
        if (!updated) {
          logger.info('Skipping software version update because the stored target changed');
          return;
        }
      } else {
        // Preserve a target that appeared after this poll read an empty collection.
        const existing = await deviceSwVersion.findOneAndUpdate(
          {},
          { $setOnInsert: { _id: initialTargetId, ...target, createdAt: now, updatedAt: now } },
          { upsert: true, new: false, timestamps: false }
        );
        if (existing) {
          logger.info('Skipping software version initialization because a target already exists');
          return;
        }
      }

      logger.info('Device latest software version updated', {
        params: { version: versions.device, deadline: pendingDeadline }
      });
      if (options.notify !== false) await this.notifyUsers(versions);
    } catch (err) {
      logger.error('Device software versions update failed');
    }
  }

  /**
     * Adapts the versions object returned by the device software
     * repository to that format of the object stored in the database.
     * @param  {Object} versions versions of the devices and its sub-components
     * @return {Object}          versions in database object format
     */
  createVersionsObject (versions) {
    const components = Object.entries(versions.components)
      .map(([name, component]) => [name, component.version]);
    return { ...Object.fromEntries(components), device: versions.device };
  }

  /**
     * Polls the device software repository to check whether a new
     * device package version has been released.
     * @async
     * @return {void}
     */
  async pollDevSwRepo () {
    try {
      const body = await fetchUtils.fetchWithRetry(this.swRepoUri, 3);
      const deviceVersion = body?.device;
      if (!isDeviceVersion(deviceVersion)) {
        logger.error('Skipping repository release with an invalid device version');
        return;
      }
      if (!verifyAgentVersion(deviceVersion).valid) {
        logger.error('Skipping repository release with an incompatible device version');
        return;
      }

      const dueDate = body.distributionDueDate;
      const hasDueDate = Number.isFinite(dueDate) ||
        (typeof dueDate === 'string' && dueDate.trim() !== '');
      const deadline = new Date(hasDueDate ? dueDate : NaN);
      if (!Number.isFinite(deadline.getTime())) {
        logger.error('Skipping repository release with an invalid deadline');
        return;
      }

      const versions = this.createVersionsObject(body);
      const stored = await this.getLatestSwVersions();
      if (stored) {
        const installedTarget = stored.versions?.device;
        if (!isDeviceVersion(installedTarget)) {
          logger.error('Skipping repository release because of an invalid stored device version');
          return;
        }

        if (isVersionGreaterEquals(installedTarget, deviceVersion)) {
          if (!isVersionGreaterEquals(deviceVersion, installedTarget)) {
            logger.info('Skipping repository device version downgrade');
            return;
          }

          const componentOnlyVersions = { ...versions, device: installedTarget };
          if (isDeepStrictEqual(stored.versions, componentOnlyVersions) &&
              isDeepStrictEqual(stored.versionDeadline, deadline)) {
            return;
          }

          await this.updateSwLatestVersions(
            stored,
            { versions: componentOnlyVersions, deadline },
            { componentOnly: true, notify: false }
          );
          return;
        }
      }

      await this.updateSwLatestVersions(stored, { versions, deadline });
    } catch (err) {
      logger.error('Failed to query device software version');
    }
  }

  /**
     * Get the value of latestVersion
     * @return {Promise} latest software version of a device and its sub-components
     */
  getLatestSwVersions () {
    return deviceSwVersion.findOne({}, 'versions versionDeadline').lean();
  }

  /**
     * Get the value of latestVersion.device
     * @return {Object} latest software version of a device only
     */
  async getLatestDevSwVersion () {
    try {
      const { versions } = await this.getLatestSwVersions();
      return versions.device;
    } catch (err) {
      logger.error('Failed to fetch device latest version', {
        params: { err: err.message }
      });
      return '';
    }
  }

  /**
     * Get version deadline
     * @return {Promise} the date the version upgrade deadline
     */
  getVersionUpDeadline () {
    return deviceSwVersion.findOne({}, 'versionDeadline'.lean());
  }
}

let deviceUpdater = null;
module.exports = {
  getSwVerUpdaterInstance: SwVersionUpdateManager.getSwVerUpdateManagerInstance
};

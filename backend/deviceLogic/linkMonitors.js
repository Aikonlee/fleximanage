// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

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

const { devices } = require('../models/devices');
const LinkMonitors = require('../models/linkMonitors');
const { getMajorVersion, getMinorVersion } = require('../versioning');

const getLinkMonitorIds = interfaces => [...new Set((interfaces || [])
  .filter(ifc => ifc?.isAssigned && ifc.type === 'WAN' && ifc.linkMonitor)
  .map(ifc => {
    const linkMonitor = ifc.linkMonitor._id || ifc.linkMonitor;
    return linkMonitor.toString();
  }))];

const monitorToTask = monitor => {
  const params = { id: monitor._id.toString() };
  if (monitor.type === 'icmp') {
    params.icmp = {
      servers: monitor.servers,
      timeout: monitor.timeout,
      attempts: monitor.attempts,
      threshold: monitor.threshold
    };
  } else if (monitor.type === 'http') {
    params.http = {
      urls: monitor.urls,
      timeout: monitor.timeout,
      attempts: monitor.attempts,
      threshold: monitor.threshold
    };
  } else {
    return null;
  }
  return { entity: 'agent', message: 'add-link-monitor', params };
};

const buildDeviceLinkMonitorTasks = async (newInterfaces, oldInterfaces, org) => {
  const newIds = getLinkMonitorIds(newInterfaces);
  const oldIds = new Set(getLinkMonitorIds(oldInterfaces));
  const addedIds = newIds.filter(id => !oldIds.has(id));
  const removedIds = [...oldIds].filter(id => !newIds.includes(id));

  const monitors = addedIds.length > 0
    ? await LinkMonitors.find({ _id: { $in: addedIds }, org }).lean()
    : [];
  const addTasks = monitors.map(monitorToTask).filter(Boolean);
  const removeTasks = removedIds.map(id => ({
    entity: 'agent',
    message: 'remove-link-monitor',
    params: { id }
  }));
  return [...addTasks, ...removeTasks];
};

const sync = async (deviceId, org, deviceRecord) => {
  let device = deviceRecord;
  if (!device?.interfaces || !device?.versions?.agent) {
    const storedDevice = await devices.findOne(
      { org, _id: deviceId },
      { interfaces: 1, versions: 1 }
    ).lean();
    if (!storedDevice) {
      return { requests: [], completeCbData: [], callComplete: false };
    }
    device = {
      ...storedDevice,
      ...device,
      interfaces: device?.interfaces || storedDevice.interfaces,
      versions: device?.versions || storedDevice.versions
    };
  }
  const emptyResult = { requests: [], completeCbData: [], callComplete: false };

  const agentVersion = device.versions?.agent;
  if (!agentVersion) return emptyResult;
  const majorVersion = getMajorVersion(agentVersion);
  const minorVersion = getMinorVersion(agentVersion);
  if (majorVersion < 6 || (majorVersion === 6 && minorVersion < 4)) {
    return emptyResult;
  }

  const monitorIds = getLinkMonitorIds(device.interfaces);
  if (monitorIds.length === 0) return emptyResult;

  const monitors = await LinkMonitors.find({
    _id: { $in: monitorIds },
    org
  }).lean();
  const requests = monitors.map(monitorToTask).filter(Boolean);

  return { requests, completeCbData: [], callComplete: false };
};

module.exports = { sync, buildDeviceLinkMonitorTasks };

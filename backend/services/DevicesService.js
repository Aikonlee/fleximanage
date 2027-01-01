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

const Service = require('./Service');
const configs = require('../configs')();
const { devices, staticroutes, dhcpModel } = require('../models/devices');
const tunnelsModel = require('../models/tunnels');
const vrrp = require('../models/vrrp');
const pathLabelsModel = require('../models/pathlabels');
const Tokens = require('../models/tokens');
const notificationsModel = require('../models/notifications');
const connections = require('../websocket/Connections')();
const { aggregateDeviceStats } = require('../deviceLogic/deviceStats');
const deviceStatus = require('../periodic/deviceStatus')();
const statusesInDb = require('../periodic/statusesInDb')();
const { deviceStats } = require('../models/analytics/deviceStats');
const mongoConns = require('../mongoConns.js')();
const mongoose = require('mongoose');
const validator = require('validator');
const net = require('net');
const pick = require('lodash/pick');
const isEqual = require('lodash/isEqual');
const uniqBy = require('lodash/uniqBy');
const keyBy = require('lodash/keyBy');
const cloneDeep = require('lodash/cloneDeep');
const logger = require('../logging/logging')({ module: module.filename, type: 'req' });
const flexibilling = require('../flexibilling');
const dispatcher = require('../deviceLogic/dispatcher');
const { validateOperations } = require('../deviceLogic/interfaces');
const {
  validateDevice,
  validateDhcpConfig,
  validateStaticRoute,
  validateQOSPolicy,
  isLocalOrBroadcastAddress
} = require('../deviceLogic/validators');
const { validateFQDN } = require('../models/validators');
const {
  mapLteNames, mapWifiNames, getBridges, parseLteStatus, getCpuInfo, calculateRecommendedVppCores, calculateOptimalVppCores
} = require('../utils/deviceUtils');
const { getAccessTokenOrgList } = require('../utils/membershipUtils');
const { generateTunnelParams } = require('../utils/tunnelUtils');
const deviceQueues = require('../utils/deviceQueue')(
  configs.get('kuePrefix'),
  configs.get('redisUrl')
);
const cidr = require('../utils/cidr');
const { TypedError, ErrorTypes } = require('../utils/errors');
const { getMatchFilters, validateFilters, validateSortField } = require('../utils/filterUtils');
const TunnelsService = require('./TunnelsService');
const { pendingTypes, getReason } = require('../deviceLogic/events/eventReasons');
const {
  activatePendingTunnelsOfDevice,
  releasePublicAddrLimiterBlockage
} = require('../deviceLogic/events');
const publicAddrInfoLimiter = require('../deviceLogic/publicAddressLimiter');
const { stripNestedApplicationSecrets } = require('../utils/applicationSecrets');
const { redact } = require('../utils/redact');
const applications = require('../models/applications');
const Vrrp = require('../models/vrrp');
const applicationStore = require('../models/applicationStore');
const { getMajorVersion, getMinorVersion, isVersionGreaterEquals } = require('../versioning');
const createError = require('http-errors');
const jwt = require('jsonwebtoken');
const { getAgentBroker } = require('../utils/httpUtils');
const Joi = require('joi');
const { getStartEndIp } = require('../utils/networks');
const errorCodes = require('../errorCodes');
const { isUnmanagedInterfaceChange } = require('./unmanagedInterfaceUpdate');

const plainSubdoc = (value) => {
  if (!value) return {};
  return typeof value.toObject === 'function' ? value.toObject() : value;
};

const sanitizeOspf = (ospf) => {
  const plain = plainSubdoc(ospf);
  const sanitized = {
    area: plain.area !== undefined && plain.area !== null ? plain.area : '0',
    keyId: plain.keyId || '',
    keyConfigured: Boolean(plain.key)
  };
  if (plain.cost !== undefined) {
    sanitized.cost = plain.cost;
  }
  return sanitized;
};

// Explicit allowlist of non-sensitive device fields permitted in query filters
// and sortField, inventoried from backend/models/devices.js and lookup/computed
// fields while excluding credentials, tokens, keys, secrets, passwords, and
// arbitrary nested configuration objects.
const DEVICE_FILTER_ALLOWLIST = new Set([
  '_id',
  'account',
  'org',
  'org._id',
  'org.name',
  'org.vxlanPort',
  'name',
  'description',
  'site',
  'hostname',
  'defaultRoute',
  'serial',
  'machineId',
  'ipList',
  'isApproved',
  'isConnected',
  'status',
  'state',
  'deviceStatus.state',
  'deviceState',
  'deviceSpecificRulesEnabled',
  'labels',
  'coords',
  'createdAt',
  'updatedAt',
  'distro.version',
  'distro.codename',
  'sync.state',
  'sync.statePrev',
  'sync.autoSync',
  'sync.trials',
  'sync.hash',
  'versions.agent',
  'versions.router',
  'versions.device',
  'versions.vpp',
  'versions.frr',
  'cpuInfo.hwCores',
  'cpuInfo.grubCores',
  'cpuInfo.vppCores',
  'cpuInfo.configuredVppCores',
  'cpuInfo.powerSaving',
  'upgradeSchedule._id',
  'upgradeSchedule.jobQueued',
  'upgradeSchedule.time',
  'upgradeSchedule.latestTry',
  'appIdentification.clients',
  'appIdentification.lastRequestTime',
  'appIdentification.lastUpdateTime',
  'qosTrafficMap.lastRequestTime',
  'qosTrafficMap.lastUpdateTime',
  'IKEv2.certificate',
  'IKEv2.expireTime',
  'IKEv2.jobQueued',
  'policies.multilink.policy',
  'policies.multilink.status',
  'policies.multilink.requestTime',
  'policies.multilink.policy._id',
  'policies.multilink.policy.name',
  'policies.multilink.policy.description',
  'policies.firewall.policy',
  'policies.firewall.status',
  'policies.firewall.requestTime',
  'policies.firewall.policy._id',
  'policies.firewall.policy.name',
  'policies.firewall.policy.description',
  'policies.qos.policy',
  'policies.qos.status',
  'policies.qos.requestTime',
  'policies.qos.policy._id',
  'policies.qos.policy.name',
  'policies.qos.policy.description',
  'pathlabels._id',
  'pathlabels.name',
  'pathlabels.description',
  'pathlabels.color',
  'pathlabels.type',
  'vrrp._id',
  'vrrp.name',
  'vrrp.virtualIp',
  'interfaces._id',
  'interfaces.name',
  'interfaces.type',
  'interfaces.isAssigned',
  'interfaces.IPv4',
  'interfaces.IPv4Mask',
  'interfaces.IPv6',
  'interfaces.IPv6Mask',
  'interfaces.PublicIP',
  'interfaces.PublicPort',
  'interfaces.NatType',
  'interfaces.useStun',
  'interfaces.useFixedPublicPort',
  'interfaces.gateway',
  'interfaces.metric',
  'interfaces.mtu',
  'interfaces.MAC',
  'interfaces.devId',
  'interfaces.parentDevId',
  'interfaces.locked',
  'interfaces.vlanTag',
  'interfaces.driver',
  'interfaces.dhcp',
  'interfaces.dnsServers',
  'interfaces.dnsDomains',
  'interfaces.useDhcpDnsServers',
  'interfaces.routing',
  'interfaces.pathlabels',
  'interfaces.monitorInternet',
  'interfaces.internetAccess',
  'interfaces.linkStatus',
  'interfaces.deviceType',
  'interfaces.bandwidthMbps.tx',
  'interfaces.bandwidthMbps.rx',
  'interfaces.qosPolicy',
  'interfaces.hasIpOnDevice',
  'interfaces.status',
  'interfaces.isConnected',
  'interfaces.createdAt',
  'interfaces.updatedAt',
  'interfaces.ospf.area',
  'interfaces.ospf.cost',
  'staticroutes._id',
  'staticroutes.destination',
  'staticroutes.gateway',
  'staticroutes.ifname',
  'staticroutes.metric',
  'staticroutes.redistributeViaOSPF',
  'staticroutes.redistributeViaBGP',
  'staticroutes.onLink',
  'staticroutes.isPending',
  'staticroutes.pendingType',
  'staticroutes.pendingReason',
  'staticroutes.pendingTime',
  'staticroutes.conditions.destination',
  'staticroutes.conditions.type',
  'staticroutes.conditions.via.devId',
  'staticroutes.conditions.via.tunnelId',
  'staticroutes.createdAt',
  'staticroutes.updatedAt',
  'dhcp._id',
  'dhcp.interface',
  'dhcp.rangeStart',
  'dhcp.rangeEnd',
  'dhcp.dns',
  'dhcp.defaultLeaseTime',
  'dhcp.maxLeaseTime',
  'dhcp.status',
  'dhcp.macAssign.host',
  'dhcp.macAssign.mac',
  'dhcp.macAssign.ipv4',
  'dhcp.macAssign.useHostNameAsDhcpOption',
  'dhcp.options.option',
  'dhcp.options.code',
  'dhcp.options.value',
  'dhcp.createdAt',
  'dhcp.updatedAt',
  'firewall.rules._id',
  'firewall.rules.description',
  'firewall.rules.direction',
  'firewall.rules.inbound',
  'firewall.rules.internalIP',
  'firewall.rules.internalPortStart',
  'firewall.rules.priority',
  'firewall.rules.enabled',
  'firewall.rules.action',
  'firewall.rules.interfaces',
  'firewall.rules.system',
  'firewall.rules.reference',
  'firewall.rules.referenceModel',
  'firewall.rules.referenceNumber',
  'firewall.rules.classification.source.ipPort.ip',
  'firewall.rules.classification.source.ipPort.ports',
  'firewall.rules.classification.source.trafficId',
  'firewall.rules.classification.source.lanNat.interface',
  'firewall.rules.classification.source.lanNat.match',
  'firewall.rules.classification.source.lanNat.action',
  'firewall.rules.classification.destination.ipProtoPort.ip',
  'firewall.rules.classification.destination.ipProtoPort.ports',
  'firewall.rules.classification.destination.ipProtoPort.protocols',
  'firewall.rules.classification.destination.ipProtoPort.interface',
  'firewall.rules.classification.destination.trafficId',
  'firewall.rules.classification.destination.trafficTags.category',
  'firewall.rules.classification.destination.trafficTags.serviceClass',
  'firewall.rules.classification.destination.trafficTags.importance',
  'firewall.rules.classification.destination.lanNat.match',
  'firewall.rules.classification.destination.lanNat.action',
  'ospf.routerId',
  'ospf.helloInterval',
  'ospf.deadInterval',
  'ospf.redistributeBgp',
  'ospf.custom',
  'bgp.enable',
  'bgp.routerId',
  'bgp.localASN',
  'bgp.keepaliveInterval',
  'bgp.holdInterval',
  'bgp.redistributeOspf',
  'bgp.custom',
  'bgp.neighbors._id',
  'bgp.neighbors.ip',
  'bgp.neighbors.remoteASN',
  'bgp.neighbors.inboundFilter',
  'bgp.neighbors.outboundFilter',
  'bgp.neighbors.sendCommunity',
  'bgp.neighbors.multiHop',
  'bgp.neighbors.custom',
  'bgp.neighbors.createdAt',
  'bgp.neighbors.updatedAt',
  'advancedRouting.custom',
  'routingFilters._id',
  'routingFilters.name',
  'routingFilters.description',
  'routingFilters.rules._id',
  'routingFilters.rules.route',
  'routingFilters.rules.action',
  'routingFilters.rules.nextHop',
  'routingFilters.rules.priority',
  'routingFilters.rules.custom',
  'edgeLoopbacks._id',
  'edgeLoopbacks.name',
  'edgeLoopbacks.ip',
  'applications.app',
  'applications.app._id',
  'applications.identifier',
  'applications.status',
  'applications.requestTime',
  'applications.app.installedVersion',
  'applications.app.appStoreApp.name',
  'applications.app.appStoreApp.identifier'
]);

const sanitizeDeviceOspf = (ospf) => {
  const plain = plainSubdoc(ospf);
  const { key, keyConfigured: _ignored, ...rest } = plain;
  return {
    ...rest,
    keyConfigured: Boolean(key)
  };
};

const sanitizeDeviceBgp = (bgp) => {
  const plain = plainSubdoc(bgp);
  if (!Array.isArray(plain.neighbors)) return plain;
  return {
    ...plain,
    neighbors: plain.neighbors.map(neighbor => {
      const { password, ...rest } = plainSubdoc(neighbor);
      return { ...rest, passwordConfigured: Boolean(password) };
    })
  };
};

const preserveBgpPasswords = (bgp, storedBgp) => {
  for (const neighbor of bgp?.neighbors ?? []) {
    delete neighbor.passwordConfigured;
    if (neighbor.password !== undefined && neighbor.password !== '') continue;
    const stored = storedBgp?.neighbors?.find(candidate => neighbor._id
      ? candidate._id?.toString() === neighbor._id.toString()
      : candidate.ip === neighbor.ip && String(candidate.remoteASN) === String(neighbor.remoteASN));
    neighbor.password = stored?.password ?? '';
  }
};

class DevicesService {
  /**
   * Execute an action on the device side
   *
   * action String Command to execute
   * commandRequest CommandRequest  (optional)
   * no response value expected for this operation
   **/
  static async devicesApplyPOST ({ org, ...deviceCommand }, { user, server }, response) {
    try {
      // Find all devices of the organization with modify permission
      let orgList = await getAccessTokenOrgList(user, org, true, null, '', true);
      if (!Array.isArray(orgList)) orgList = [];
      orgList = orgList
        .filter(Boolean)
        .map(o => (typeof o === 'object' && o.id ? o.id : o).toString());
      if (orgList.length === 0) {
        return Service.rejectResponse(
          'You do not have permission to access this organization',
          403
        );
      }
      const devicesIds = deviceCommand.devices && Object.keys(deviceCommand.devices);
      const filter = { org: { $in: orgList } };
      if (devicesIds && devicesIds.length > 0) {
        filter._id = { $in: devicesIds };
      }
      const opDevices = await devices.find(filter);
      if (opDevices.length === 0) {
        return Service.rejectResponse('Devices not found', 404);
      }
      // Apply the device command
      const { ids, status, message } = await dispatcher.apply(opDevices, deviceCommand.method,
        user, { org: orgList[0], ...deviceCommand });
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      return Service.successResponse({ ids, status, message }, 202);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Execute an action on the device side
   *
   * action String Command to execute
   * commandRequest CommandRequest  (optional)
   * no response value expected for this operation
   **/
  static async devicesIdApplyPOST ({ id, org, ...deviceCommand }, { user, server }, response) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const opDevice = await devices.find({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });

      if (opDevice.length !== 1) return Service.rejectResponse('Device not found', 404);

      const {
        ids, status, message, errorCodes = []
      } = await dispatcher.apply(opDevice, deviceCommand.method,
        user, { org: orgList[0], ...deviceCommand });
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      return Service.successResponse({ ids, status, message, errorCodes }, 202);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Select the API fields from mongo Device Object
   *
   * @param {mongo Device Object} item
   */
  static async selectDeviceParams (item) {
    try {
      logger.info('selectDeviceParams start', { params: { itemId: item?._id } });
      if (!item) return null;
      const deviceId = item._id ? item._id.toString() : 'unknown';
      logger.info('selectDeviceParams deviceId', { params: { deviceId } });

      // Pick relevant fields
      const retDevice = pick(item, [
        'org',
        'description',
        'machineId',
        'site',
        'hostname',
        'serial',
        'name',
        '_id',
        'isApproved',
        'fromToken',
        'account',
        'ipList',
        'policies',
        'applications',
        // Internal array, objects
        'labels',
        'upgradeSchedule',
        'sync',
        'ospf',
        'coords',
        'bgp',
        'routingFilters',
        'cpuInfo',
        'distro',
        'advancedRouting'
      ]);

      if (retDevice.applications) {
        retDevice.applications = stripNestedApplicationSecrets(retDevice.applications);
      }
      retDevice.isConnected = connections.isConnected(retDevice.machineId);
      const deviceStatusObj = deviceStatus.getDeviceStatus(retDevice.machineId);
      retDevice.state = (deviceStatusObj && deviceStatusObj.state) || 'pending';
      if (retDevice.ospf && typeof retDevice.ospf === 'object') {
        const plainDeviceOspf = plainSubdoc(retDevice.ospf);
        if ('key' in plainDeviceOspf) {
          retDevice.ospf = sanitizeDeviceOspf(plainDeviceOspf);
        }
      }

      if (retDevice.bgp) retDevice.bgp = sanitizeDeviceBgp(retDevice.bgp);

      // pick interfaces
      let retInterfaces;
      if (item.interfaces) {
        logger.info('selectDeviceParams interfaces exist', { params: { count: item.interfaces.length } });
        retInterfaces = await Promise.all(item.interfaces.filter(i => i).map(async i => {
          const retIf = pick(i, [
            'IPv6',
            'PublicIP',
            'PublicPort',
            'NatType',
            'useStun',
            'useFixedPublicPort',
            'internetAccess',
            'monitorInternet',
            'linkMonitor',
            'linkStatus',
            'gateway',
            'metric',
            'mtu',
            'dhcp',
            'IPv4',
            'type',
            'MAC',
            'routing',
            'IPv6Mask',
            'isAssigned',
            'driver',
            'IPv4Mask',
            'name',
            'devId',
            'parentDevId',
            'vlanTag',
            'locked',
            '_id',
            'pathlabels',
            'deviceType',
            'configuration',
            'deviceParams',
            'qosPolicy',
            'bandwidthMbps',
            'dnsServers',
            'dnsDomains',
            'useDhcpDnsServers',
            'ospf'
          ]);
          if (retIf._id) {
            retIf._id = retIf._id.toString();
          }
          retIf.linkMonitor = retIf.linkMonitor ? retIf.linkMonitor.toString() : null;
          if (retIf.qosPolicy) {
            retIf.qosPolicy = (retIf.qosPolicy._id ? retIf.qosPolicy._id : retIf.qosPolicy)
              .toString();
          }
          if (retIf.ospf !== undefined) {
            retIf.ospf = sanitizeOspf(retIf.ospf);
          }
          // if device is not connected then internet access status is unknown
          retIf.internetAccess = retDevice.isConnected ? retIf.internetAccess : '';
          retIf.linkStatus = retDevice.isConnected ? retIf.linkStatus : '';

          retIf.isPublicAddressRateLimited =
            await publicAddrInfoLimiter.isBlocked(`${deviceId}:${retIf._id}`);

          return retIf;
        }));
      } else retInterfaces = [];

      let retStaticRoutes;
      if (item.staticroutes) {
        retStaticRoutes = item.staticroutes.filter(r => r).map(r => {
          const retRoute = pick(r, [
            '_id',
            'destination',
            'gateway',
            'ifname',
            'metric',
            'redistributeViaOSPF',
            'redistributeViaBGP',
            'isPending',
            'pendingReason',
            'onLink',
            'conditions'
          ]);
          if (retRoute._id) {
            retRoute._id = retRoute._id.toString();
          }
          return retRoute;
        });
      } else retStaticRoutes = [];

      let retDhcpList;
      if (item.dhcp) {
        retDhcpList = item.dhcp.filter(d => d).map(d => {
          const retDhcp = pick(d, [
            '_id',
            'interface',
            'rangeStart',
            'rangeEnd',
            'dns',
            'status',
            'isPending',
            'pendingReason',
            'options',
            'defaultLeaseTime',
            'maxLeaseTime'
          ]);

          let macAssignList;
          if (d.macAssign) {
            macAssignList = d.macAssign.filter(m => m).map(m => {
              return pick(m, [
                'host', 'mac', 'ipv4', 'useHostNameAsDhcpOption'
              ]);
            });
          } else macAssignList = [];

          retDhcp.macAssign = macAssignList;
          if (retDhcp._id) {
            retDhcp._id = retDhcp._id.toString();
          }
          return retDhcp;
        });
      } else retDhcpList = [];

      const retFirewallRules = (item.firewall && item.firewall.rules)
        ? item.firewall.rules.filter(r => r).map(r => {
          const retRule = pick(r, [
            '_id',
            'description',
            'priority',
            'enabled',
            'direction',
            'inbound',
            'classification',
            'action',
            'internalIP',
            'internalPortStart',
            'interfaces',
            'system',
            'reference'
          ]);
          if (retRule._id) {
            retRule._id = retRule._id.toString();
          }
          return retRule;
        })
        : [];

      logger.info('selectDeviceParams before org handling', { params: { deviceId } });
      // "org" can be "populated" or by aggregation "lookup".
      // The lookup doesn't return "mongoose.Document" so there is no toObject() method in prototype.
      if (retDevice.org instanceof mongoose.Document) {
        retDevice.org = retDevice.org.toObject();
      }
      // ret.org should be organization ID due to backward compatibility.
      // we adding the organization info to a new field
      if (retDevice.org && typeof retDevice.org === 'object') {
        retDevice.orgInfo = {
          vxlanPort: retDevice.org.vxlanPort
        };
        retDevice.org = retDevice.org._id ? retDevice.org._id.toString() : (retDevice.org.toString ? retDevice.org.toString() : retDevice.org);
      } else if (retDevice.org) {
        retDevice.org = retDevice.org.toString ? retDevice.org.toString() : retDevice.org;
      }

      if (retDevice._id) {
        retDevice._id = retDevice._id.toString();
      }
      if (retDevice.account) {
        retDevice.account = retDevice.account.toString();
      }

      logger.info('selectDeviceParams before upgradeSchedule handling', { params: { deviceId } });
      if (item.upgradeSchedule) {
        retDevice.upgradeSchedule = pick(item.upgradeSchedule, ['jobQueued', '_id', 'time']);
        if (retDevice.upgradeSchedule._id) {
          retDevice.upgradeSchedule._id = retDevice.upgradeSchedule._id.toString();
        }
        retDevice.upgradeSchedule.time = (retDevice.upgradeSchedule.time && retDevice.upgradeSchedule.time.toISOString)
          ? retDevice.upgradeSchedule.time.toISOString()
          : null;
      } else {
        retDevice.upgradeSchedule = { jobQueued: false, _id: null, time: null };
      }

      retDevice.versions = pick(item.versions, ['agent', 'router', 'device', 'vpp', 'frr']);
      retDevice.interfaces = retInterfaces;
      retDevice.staticroutes = retStaticRoutes;
      retDevice.dhcp = retDhcpList;
      retDevice.deviceSpecificRulesEnabled = item.deviceSpecificRulesEnabled;
      retDevice.firewall = {
        rules: retFirewallRules
      };
      // Add interface stats and the aggregate pps/bps shape used by the device list
      const deviceStatusInfo = retDevice.isConnected
        ? deviceStatus.getDeviceStatus(retDevice.machineId) || {}
        : {};
      retDevice.deviceStatus = deviceStatusInfo;
      retDevice.stats = aggregateDeviceStats(deviceStatusInfo.ifStats);

      logger.info('selectDeviceParams end', { params: { deviceId } });
      return retDevice;
    } catch (err) {
      logger.error('selectDeviceParams failed', { params: { itemId: item?._id, error: err.message, stack: err.stack } });
      throw err;
    }
  }

  /**
   * Get all registered devices
   *
   * offset Integer The number of items to skip before starting to collect the result set (optional)
   * limit Integer The numbers of items to return (optional)
   * returns List
   **/
  static async devicesGET (requestParams, { user }, response) {
    const { org, offset, limit, sortField, sortOrder, filters } = requestParams;
    try {
      let parsedFilters = [];
      if (filters) {
        try {
          parsedFilters = JSON.parse(filters);
        } catch (parseErr) {
          throw createError(400, 'Invalid filters parameter');
        }
        validateFilters(parsedFilters, DEVICE_FILTER_ALLOWLIST);
      }
      if (sortField) {
        validateSortField(sortField, DEVICE_FILTER_ALLOWLIST);
      }

      const orgList = await getAccessTokenOrgList(user, org, false);
      const updateStatusInDb = (filters && /state|isConnected|sync/.test(filters)) ||
        /state|isConnected|sync/.test(sortField);
      if (updateStatusInDb) {
        // need to update changed statuses from memory to DB
        await statusesInDb.updateDevicesStatuses(orgList);
      }
      const hasFilters = parsedFilters.length > 0;

      const pipeline = [
        {
          $match: {
            org: { $in: orgList.map(o => new mongoose.Types.ObjectId(o)) }
          }
        },
        ...hasFilters
          ? ([
              {
                $lookup: {
                  from: 'multilinkpolicies',
                  localField: 'policies.multilink.policy',
                  foreignField: '_id',
                  as: 'policies.multilink.policy'
                }
              },
              {
                $unwind: {
                  path: '$policies.multilink.policy',
                  preserveNullAndEmptyArrays: true
                }
              },
              {
                $lookup: {
                  from: 'firewallpolicies',
                  localField: 'policies.firewall.policy',
                  foreignField: '_id',
                  as: 'policies.firewall.policy'
                }
              },
              {
                $unwind: {
                  path: '$policies.firewall.policy',
                  preserveNullAndEmptyArrays: true
                }
              },
              {
                $lookup: {
                  from: 'qospolicies',
                  localField: 'policies.qos.policy',
                  foreignField: '_id',
                  as: 'policies.qos.policy'
                }
              },
              {
                $unwind: {
                  path: '$policies.qos.policy',
                  preserveNullAndEmptyArrays: true
                }
              },
              {
                $lookup: {
                  from: 'pathlabels',
                  localField: 'interfaces.pathlabels',
                  foreignField: '_id',
                  as: 'pathlabels'
                }
              },
              {
                $lookup: {
                  from: 'vrrps',
                  localField: '_id',
                  foreignField: 'devices.device',
                  as: 'vrrp'
                }
              }
            ])
          : [],
        {
          $lookup: {
            from: 'organizations',
            localField: 'org',
            foreignField: '_id',
            as: 'org'
          }
        },
        {
          $unwind: {
            path: '$org'
          }
        },
        {
          $addFields: {
            _id: { $toString: '$_id' },
            'deviceStatus.state': {
              $cond: [{ $eq: ['$isConnected', true] }, '$status', 'pending']
            },
            'sync.statePrev': '$sync.state',
            'sync.state': {
              $cond: [{ $eq: ['$isConnected', true] }, '$sync.state', 'unknown']
            }
          }
        }
      ];

      // The stages associated with apps are relatively heavy.
      // They are used only for filtering. No need to run them every time
      if (parsedFilters.find(f => f.key.includes('applications'))) {
        pipeline.push(...deviceApplicationFilters);
      }

      if (parsedFilters.length > 0) {
        let populateInterfacesQosPolicy = false;
        parsedFilters = parsedFilters.map(({ key, op, val }) => {
          if (key.startsWith('policies.qos.policy')) {
            // check interfaces specific policy also
            populateInterfacesQosPolicy = true;
            const combinedKey = key + '|interfacesQosPolicy.' + key.split('.').pop();
            return { key: combinedKey, op, val };
          } else {
            return { key, op, val };
          }
        });
        if (populateInterfacesQosPolicy) {
          pipeline.push({
            $lookup: {
              from: 'qospolicies',
              localField: 'interfaces.qosPolicy',
              foreignField: '_id',
              as: 'interfacesQosPolicy'
            }
          });
        }
        const matchFilters = getMatchFilters(parsedFilters);
        if (matchFilters.length > 0) {
          pipeline.push({
            $match: { $and: matchFilters }
          });
        }
      }
      if (sortField) {
        const order = sortOrder.toLowerCase() === 'desc' ? -1 : 1;
        pipeline.push({
          $sort: { [sortField]: order }
        });
      };
      const paginationParams = [{
        $skip: offset > 0 ? +offset : 0
      }];
      if (limit !== undefined) {
        paginationParams.push({ $limit: +limit });
      };

      if (requestParams.response === 'summary') {
        pipeline.push({
          $project: {
            org: { $toString: '$org._id' },
            orgInfo: {
              vxlanPort: '$org.vxlanPort'
            },
            isApproved: 1,
            isConnected: 1,
            name: 1,
            description: 1,
            serial: 1,
            hostname: 1,
            machineId: 1,
            sync: 1,
            versions: 1,
            coords: 1,
            interfaces: {
              isAssigned: 1,
              name: 1,
              type: 1,
              IPv4: 1,
              PublicIP: 1,
              devId: 1,
              parentDevId: 1,
              locked: 1,
              vlanTag: 1
            },
            pathlabels: { name: 1, description: 1, color: 1, type: 1 },
            'policies.multilink': { status: 1, policy: { name: 1, description: 1 } },
            'policies.firewall': { status: 1, policy: { name: 1, description: 1 } },
            'policies.qos': { status: 1, policy: { name: 1, description: 1 } },
            applications: 1,
            cpuInfo: 1,
            deviceState: '$deviceStatus.state'
          }
        });
      } else if (requestParams.response === 'ids') {
        pipeline.push({ $project: { _id: 1, name: 1 } });
      } else {
        // fields to return in detailed response
        const respFields = [
          'org',
          'description',
          'machineId',
          'site',
          'hostname',
          'serial',
          'name',
          'isApproved',
          'fromToken',
          'account',
          'ipList',
          'policies',
          'pathlabels',
          'versions',
          'staticroutes',
          'dhcp',
          'deviceSpecificRulesEnabled',
          'firewall',
          'qosPolicy',
          'bandwidthMbps',
          'upgradeSchedule',
          'sync',
          'ospf',
          'isConnected',
          'deviceState',
          'cpuInfo',
          'coords',
          'distro'
        ];
        // populate pathlabels for every interface
        pipeline.push({
          $unwind: {
            path: '$interfaces',
            preserveNullAndEmptyArrays: true
          }
        }, {
          $lookup: {
            from: 'pathlabels',
            localField: 'interfaces.pathlabels',
            foreignField: '_id',
            as: 'interfaces.pathlabels'
          }
        }, {
          $addFields: {
            'interfaces.pathlabels': {
              $map: {
                input: '$interfaces.pathlabels',
                as: 'pl',
                in: {
                  _id: { $toString: '$$pl._id' },
                  name: '$$pl.name',
                  description: '$$pl.description',
                  color: '$$pl.color',
                  type: '$$pl.type'
                }
              }
            }
          }
        }, {
          $group: {
            _id: '$_id',
            // name: { $first: '$name' },
            ...respFields.reduce((r, f) => ({ ...r, [f]: { $first: '$' + f } }), { }),
            interfaces: { $push: '$interfaces' }
          }
        });
      }
      pipeline.push({
        $facet: {
          records: paginationParams,
          meta: [{ $count: 'total' }]
        }
      });

      const paginated = await devices.aggregate(pipeline).allowDiskUse(true);
      logger.info('devicesGET aggregation complete', { params: { count: paginated[0].records.length } });
      if (paginated[0].meta.length > 0) {
        response.setHeader('records-total', paginated[0].meta[0].total);
      };
      let devicesMap;
      if (requestParams.response === 'summary') {
        // add pending notifications count for the summary request
        const pendingNotificationsArr = await notificationsModel.aggregate([
          {
            $match: {
              org: { $in: orgList.map(o => new mongoose.Types.ObjectId(o)) }
            }
          },
          {
            $unwind: '$targets'
          },
          {
            $match: {
              status: 'unread',
              $or: [{ resolved: false }, { isInfo: true }],
              'targets.deviceId': {
                $in: paginated[0].records.map(d => new mongoose.Types.ObjectId(d._id)),
                $exists: true,
                $ne: null
              }
            }
          },
          {
            $group: {
              _id: '$targets.deviceId',
              count: { $sum: 1 }
            }
          },
          {
            $project: {
              _id: { $toString: '$_id' },
              count: 1
            }
          }
        ]);
        devicesMap = paginated[0].records.map(d => {
          const { count } = pendingNotificationsArr.find(n => n._id === d._id) || { count: 0 };
          d.pendingNotifications = count;
          if (!updateStatusInDb) {
            // get the actual status from memory if it was not updated in DB
            d.isConnected = connections.isConnected(d.machineId);
            d.deviceStatus = d.isConnected
              ? deviceStatus.getDeviceStatus(d.machineId) || { state: d.deviceState }
              : {};
            if (d.isConnected) {
              // sync is set to 'unknown' in query for correct filtering if device not connected
              d.sync.state = d.sync.statePrev;
            }
          } else {
            d.deviceStatus = { state: d.deviceState };
          }
          return d;
        });
      } else if (requestParams.response === 'ids') {
        devicesMap = paginated[0].records;
      } else {
        devicesMap = await Promise.all(paginated[0].records.map(async d => {
          return await DevicesService.selectDeviceParams(d);
        }));
      }
      return Service.successResponse(devicesMap);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  static async devicesUpgdSchedPOST ({ org, ...devicesUpgradeRequest }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const query = { _id: { $in: devicesUpgradeRequest.devices }, org: { $in: orgList } };
      const numOfIdsFound = await devices.countDocuments(query);

      // The request is considered invalid if not all device IDs
      // are found in the database. This is done to prevent a partial
      // schedule of the devices in case of a user's mistake.
      if (numOfIdsFound < devicesUpgradeRequest.devices.length) {
        return Service.rejectResponse('Some devices were not found', 404);
      }

      const set = {
        $set: {
          upgradeSchedule: {
            time: devicesUpgradeRequest.date,
            manual: true,
            latestTry: null,
            jobQueued: false
          }
        }
      };

      const options = { upsert: false, useFindAndModify: false };
      await devices.updateMany(query, set, options);
      return Service.successResponse(null, 204);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  static async devicesIdUpgdSchedPOST ({ id, org, ...deviceUpgradeRequest }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const query = { _id: id, org: { $in: orgList } };
      const set = {
        $set: {
          upgradeSchedule: {
            time: deviceUpgradeRequest.date,
            manual: true,
            latestTry: null,
            jobQueued: false
          }
        }
      };

      const options = { upsert: false, useFindAndModify: false };
      const res = await devices.updateOne(query, set, options);
      if (res.n === 0) {
        return Service.rejectResponse('Device not found', 404);
      } else {
        return Service.successResponse(null, 204);
      }
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Get device software version
   *
   * returns DeviceLatestVersion
   **/
  static async devicesLatestVersionsGET ({ org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);

      const { versions, versionDeadline, distros } = (await devices.aggregate([
        {
          $facet: {
            found: [
              { $match: { org: { $in: orgList.map(o => new mongoose.Types.ObjectId(o)) } } },
              { $project: { distro: { $ifNull: ['$distro.codename', 'NA'] } } },
              { $group: { _id: '$distro', count: { $sum: 1 } } }
            ]
          }
        },
        {
          $project: {
            result: {
              $cond: {
                if: { $eq: [{ $size: '$found' }, 0] },
                then: [{ _id: 'NA', count: 0 }],
                else: '$found'
              }
            }
          }
        },
        { $unwind: '$result' },
        { $group: { _id: null, data: { $push: { k: '$result._id', v: '$result.count' } } } },
        {
          $lookup: {
            from: 'deviceswversions',
            pipeline: [{ $project: { versions: 1, versionDeadline: 1 } }],
            as: 'versions'
          }
        },
        {
          $project: {
            _id: 0,
            distros: { $arrayToObject: '$data' },
            versions: { $first: '$versions.versions' },
            versionDeadline: { $first: '$versions.versionDeadline' }
          }
        }]))[0];

      return Service.successResponse({
        versions,
        versionDeadline,
        distros
      });
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device
   *
   * id String Numeric ID of the Device to retrieve
   * Returns Device
   **/
  static async devicesIdGET ({ id, org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const result = await devices.findOne({ _id: id, org: { $in: orgList } })
        .populate('interfaces.pathlabels', '_id name description color type')
        .populate('policies.firewall.policy', '_id name description rules')
        .populate('policies.multilink.policy', '_id name description')
        .populate('policies.qos.policy', '_id name description')
        .populate('org', 'vxlanPort')
        .populate({
          path: 'applications.app',
          populate: {
            path: 'appStoreApp'
          }
        });

      if (!result) {
        return Service.rejectResponse('Device not found', 404);
      }

      const device = await DevicesService.selectDeviceParams(result);

      return Service.successResponse([device]);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device configuration
   *
   * id String Numeric ID of the Device to retrieve configuration from
   * Returns Device Configuration
   **/
  static async devicesIdConfigurationGET ({ id, org }, { user }) {
    let deviceStatus = 'unknown';
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.find({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!device || device.length === 0) {
        return Service.rejectResponse('Device not found', 404);
      }

      if (!connections.isConnected(device[0].machineId)) {
        return Service.successResponse({
          error: null,
          deviceStatus: 'disconnected',
          configuration: []
        });
      }
      deviceStatus = 'connected';

      const deviceConf = await connections.deviceSendMessage(
        null,
        device[0].machineId,
        { entity: 'agent', message: 'get-device-config' },
        configs.get('directMessageTimeout', 'number')
      );

      if (!deviceConf.ok) {
        logger.error('Failed to get device configuration', {
          params: {
            deviceId: id,
            response: deviceConf.message
          }
        });
        return Service.rejectResponse('Failed to get device configuration');
      }

      // Skip items with empty params
      const configuration = !Array.isArray(deviceConf.message)
        ? []
        : redact(stripNestedApplicationSecrets(deviceConf.message.filter(item => item.params)));

      return Service.successResponse({
        error: null,
        deviceStatus: 'connected',
        configuration
      });
    } catch (e) {
      return DevicesService.handleRequestError(e,
        { deviceStatus: deviceStatus, configuration: [] });
    }
  }

  /**
   * Retrieve device recovery info
   *
   * id   - String Numeric ID of the Device to retrieve recovery info from
   * org  - String containing the organization the device belongs to
   * Returns Device Recovery Info
   **/
  static async devicesIdRecoveryInfoGET ({ id, org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true, null, '', true);

      // Find device for ID
      const deviceObject = await devices.findOne({
        _id: id,
        org: { $in: orgList }
      }, 'fromToken deviceToken').lean();
      if (!deviceObject) {
        return Service.rejectResponse('Device not found', 404);
      };

      let decodedToken;
      // Get device token
      if (deviceObject?.fromToken) {
        // Try to find the token from name,
        // it may not always kept in the system or changed, so might failed
        const token = await Tokens.findOne({
          name: deviceObject.fromToken,
          org: orgList[0]
        }, 'token').lean();
        if (token?.token) {
          // Try to get the server from the token
          decodedToken = jwt.decode(token.token);
        }
      }
      const server = getAgentBroker(decodedToken?.server);

      // Generate response
      return Service.successResponse({
        deviceToken: deviceObject.deviceToken,
        server: server
      });
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  // eslint-disable-next-line max-len
  static async devicesIdInterfacesIdStatusGET ({ id, interfaceId, org, getEdgeData = 'false' }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);

      const deviceObject = await devices.findOne({
        _id: id,
        org: { $in: orgList },
        'interfaces._id': interfaceId
      }).lean();

      if (!deviceObject) {
        return Service.rejectResponse('Device or Interface not found', 404);
      };

      const ifc = deviceObject.interfaces.find(i => i._id.toString() === interfaceId);

      const supportedMessages = {
        lte: {
          message: 'get-lte-info',
          defaultResponse: {
            connectivity: false,
            simStatus: '',
            signals: {},
            hardwareInfo: {},
            packetServiceState: {},
            phoneNumber: '',
            systemInfo: {},
            defaultSettings: {},
            pinState: {},
            connectionState: '',
            registrationNetworkState: {},
            state: null,
            sim: {}
          },
          parseResponse: async response => {
            response = parseLteStatus(response);

            const apnIsDiff = !isEqual(ifc.deviceParams.defaultSettings, response.defaultSettings);
            const pinStateIsDiff = !isEqual(ifc.deviceParams.initial_pin1_state, response.pinState);

            const update = {};
            if (apnIsDiff) {
              update['interfaces.$.deviceParams.defaultSettings'] = response.defaultSettings;
            }
            if (pinStateIsDiff) {
              update['interfaces.$.deviceParams.initial_pin1_state'] = response.pinState;
            }

            if (Object.keys(update).length > 0) {
              await devices.updateOne(
                { _id: id, org: { $in: orgList }, 'interfaces._id': interfaceId },
                { $set: update }
              );
            }

            // update server stats cache, so the UI will have the most updated data
            deviceStatus.setDeviceLteStatus(deviceObject.machineId, ifc.devId, response);
            response = deviceStatus.getDeviceLteStatus(deviceObject.machineId, ifc.devId);
            return response;
          },
          getCached: () => deviceStatus.getDeviceLteStatus(deviceObject.machineId, ifc.devId)
        },
        wifi: {
          message: 'get-wifi-info',
          defaultResponse: {
            clients: [],
            accessPointStatus: false
          },
          parseResponse: async response => {
            response = mapWifiNames(response);
            return response;
          },
          getCached: () => deviceStatus.getDeviceWifiStatus(deviceObject.machineId, ifc.devId)
        }
      };

      const message = supportedMessages[ifc.deviceType];
      if (!message) {
        throw new Error('Status request is supported for WiFi or LTE interfaces');
      }

      // default is to take cached data
      if (getEdgeData === 'false' && message.getCached) {
        return Service.successResponse({
          error: null,
          deviceStatus: 'unknown',
          status: message.getCached()
        });
      }

      if (!connections.isConnected(deviceObject.machineId)) {
        return Service.successResponse({
          error: null,
          deviceStatus: 'disconnected',
          status: message.defaultResponse
        });
      }

      let response = message.defaultResponse;
      try {
        response = await connections.deviceSendMessage(
          null,
          deviceObject.machineId,
          {
            entity: 'agent',
            message: message.message,
            params: { dev_id: ifc.devId }
          },
          configs.get('directMessageTimeout', 'number')
        );
      } catch (e) {
        return DevicesService.handleRequestError(e,
          { deviceStatus: 'connected', status: response });
      }

      if (!response.ok) {
        logger.error('Failed to get interface info', {
          params: {
            deviceId: id, response: response.message
          }
        });
        return Service.rejectResponse('Failed to get interface status', 500);
      }

      let status = response.message;
      if (message.parseResponse) {
        status = await message.parseResponse(status);
      }

      return Service.successResponse({
        error: null,
        deviceStatus: 'connected',
        status
      });
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device logs information
   *
   * id String Numeric ID of the Device to fetch information about
   * offset Integer The number of items to skip before starting to collect the result set (optional)
   * limit Integer The numbers of items to return (optional)
   * filter String Filter to be applied (optional)
   * returns DeviceLog
   **/
  static async devicesIdLogsGET ({ id, org, offset, limit, filter }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.find({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!device || device.length === 0) {
        return Service.rejectResponse('Device not found', 404);
      }

      const isApplication = await applicationStore.findOne({ identifier: filter });
      if (isApplication) {
        const installedApp = await applications.aggregate([
          { $match: { org: { $in: orgList.map(o => new mongoose.Types.ObjectId(o)) } } },
          {
            $lookup: {
              from: 'applicationStore',
              localField: 'appStoreApp',
              foreignField: '_id',
              as: 'app'
            }
          },
          { $unwind: '$app' },
          { $match: { 'app.identifier': filter } }
        ]).allowDiskUse(true);

        if (!installedApp.length) {
          return Service.rejectResponse('Application is not installed', 404);
        }
      }

      if (!connections.isConnected(device[0].machineId)) {
        return Service.successResponse({
          error: null,
          deviceStatus: 'disconnected',
          logs: []
        });
      }

      const params = {
        lines: limit || '100',
        filter: filter || 'all'
      };

      if (isApplication) {
        params.application = {
          identifier: filter
        };
        params.filter = 'application';
      }

      const deviceLogs = await connections.deviceSendMessage(
        null,
        device[0].machineId,
        {
          entity: 'agent',
          message: 'get-device-logs',
          params: params
        },
        configs.get('directMessageTimeout', 'number')
      );

      if (!deviceLogs.ok) {
        let errorMessage = '';
        switch (filter) {
          case 'fwagent':
            errorMessage = 'Failed to get flexiEdge agent logs';
            break;
          case 'syslog':
            errorMessage = 'Failed to get syslog logs';
            break;
          case 'dhcp':
            errorMessage =
              'Failed to get DHCP Server logs.' +
              ' Please verify DHCP Server is enabled on the device';
            break;
          case 'vpp':
            errorMessage = 'Failed to get VPP logs';
            break;
          case 'ospf':
            errorMessage = 'Failed to get OSPF logs';
            break;
          case 'hostapd':
            errorMessage = 'Failed to get Hostapd logs';
            break;
          case 'agentui':
            errorMessage = 'Failed to get flexiEdge UI logs';
            break;
          case 'application_ids':
            errorMessage = 'Failed to get Application Identification logs';
            break;
          default:
            errorMessage = 'Failed to get device logs';
        }
        logger.error(errorMessage, {
          params: {
            deviceId: id,
            response: deviceLogs.message,
            filter: filter
          }
        });
        return Service.rejectResponse(errorMessage, 500);
      }

      return Service.successResponse({
        error: null,
        deviceStatus: 'connected',
        logs: deviceLogs.message
      });
    } catch (e) {
      return DevicesService.handleRequestError(e, { deviceStatus: 'connected', logs: [] });
    }
  }

  static async devicesIdPacketTracesGET ({ id, org, packets, timeout }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.find({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!device || device.length === 0) {
        return Service.rejectResponse('Device not found', 404);
      }

      if (!connections.isConnected(device[0].machineId)) {
        return Service.successResponse({
          error: null,
          deviceStatus: 'disconnected',
          traces: []
        });
      }

      timeout = timeout || 5;
      const devicePacketTraces = await connections.deviceSendMessage(
        null,
        device[0].machineId,
        {
          entity: 'agent',
          message: 'get-device-packet-traces',
          params: {
            packets: packets || 100,
            timeout: timeout
          }
        },
        timeout + configs.get('directMessageTimeout', 'number')
      );

      if (!devicePacketTraces.ok) {
        logger.error('Failed to get device packet traces', {
          params: {
            deviceId: id,
            response: devicePacketTraces.message
          }
        });
        return Service.rejectResponse('Failed to get device packet traces', 500);
      }

      return Service.successResponse({
        error: null,
        deviceStatus: 'connected',
        traces: devicePacketTraces.message
      });
    } catch (e) {
      return DevicesService.handleRequestError(e, { deviceStatus: 'connected', traces: [] });
    }
  }

  static async devicesIdBgpStatusGET ({ id, org, getEdgeData = 'false' }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.findOne({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      }, 'machineId versions'); // add project to return relevant fields only

      if (!device) {
        return Service.rejectResponse('Device not found', 404);
      }

      const majorVersion = getMajorVersion(device.versions?.agent);
      const minorVersion = getMinorVersion(device.versions?.agent);

      if (majorVersion < 6 || (majorVersion === 6 && minorVersion < 3)) {
        return Service.rejectResponse(
          'Devices with a version lower than 6.3.X do not support the BGP status', 400);
      }

      if (getEdgeData === 'false') {
        return Service.successResponse({
          error: null,
          deviceStatus: 'unknown',
          status: deviceStatus.getDeviceBgpStatus(device.machineId)
        });
      }

      if (!connections.isConnected(device.machineId)) {
        return Service.rejectResponse('Device must be connected when getEdgeData is set', 400);
      }

      const bgpStatusResponse = await connections.deviceSendMessage(
        null,
        device.machineId,
        {
          entity: 'agent',
          message: 'get-bgp-status'
        }
      );

      if (!bgpStatusResponse.ok) {
        logger.error('Failed to get BGP status', {
          params: {
            deviceId: id,
            response: bgpStatusResponse.message
          }
        });
        return Service.rejectResponse('Failed to get BGP status', 500);
      }

      // update server stats cache, so the UI will have the most updated data
      const data = deviceStatus.setDeviceBgpStatus(device.machineId, bgpStatusResponse.message);

      return Service.successResponse({
        error: null,
        deviceStatus: 'connected',
        status: data
      });
    } catch (e) {
      return DevicesService.handleRequestError(e, { deviceStatus: 'connected', status: {} });
    }
  }

  /**
   * Remove data that is owned by deleted devices and is not needed anymore:
   * notifications, analytics statistics and jobs in the device queue.
   * Called after the devices were removed from the DB (these models live on
   * the analytics connection / redis, so they can't join the main DB
   * transaction). Failures are logged but do not fail the delete request,
   * the device itself is already gone.
   *
   * Note: inactive tunnels are intentionally kept, they serve as a pool of
   * tunnel numbers that is reused when new tunnels are created.
   *
   * @param {Array} delDevices deleted device documents (_id, org, machineId)
   */
  static async cleanupDeletedDevicesData (delDevices) {
    const devIds = delDevices.map(d => d._id);
    try {
      await notificationsModel.deleteMany({ 'targets.deviceId': { $in: devIds } });
    } catch (err) {
      logger.warn('Failed to remove notifications of deleted devices', {
        params: { devIds, err: err.message }
      });
    }
    try {
      await deviceStats.deleteMany({ device: { $in: devIds } });
    } catch (err) {
      logger.warn('Failed to remove statistics of deleted devices', {
        params: { devIds, err: err.message }
      });
    }
    for (const dev of delDevices) {
      for (const state of ['inactive', 'delayed', 'failed', 'complete']) {
        try {
          // collect first, removing while iterating would shift the ranges
          const jobs = [];
          await deviceQueues.iterateJobs(state, (job) => { jobs.push(job); }, dev.machineId);
          for (const job of jobs) {
            await new Promise((resolve) => job.remove(() => resolve()));
          }
        } catch (err) {
          logger.warn('Failed to remove queue jobs of deleted device', {
            params: { machineId: dev.machineId, state, err: err.message }
          });
        }
      }
      // kue keeps a per-type (per-machineId) list and a set of known types,
      // drop them as well so nothing of the device is left in redis
      const client = deviceQueues.queue && deviceQueues.queue.client;
      if (client && dev.machineId) {
        await new Promise((resolve) => {
          client.multi()
            .del(client.getKey(`${dev.machineId}:jobs`))
            .srem(client.getKey('job:types'), dev.machineId)
            .exec((err) => {
              if (err) {
                logger.warn('Failed to remove queue keys of deleted device', {
                  params: { machineId: dev.machineId, err: err.message }
                });
              }
              resolve();
            });
        });
      }
    }
  }

  /**
   * Delete all devices matched the filters
   *
   * no response value expected for this operation
   **/
  static async devicesDELETE ({ org, removeVrrp = false, ...devicesDeleteRequest }, { user }) {
    let orgList;
    let errorData = null;

    try {
      let delDevices;
      let devIds;
      await mongoConns.mainDBwithTransaction(async (session) => {
        orgList = await getAccessTokenOrgList(user, org, true);
        const query = { org: { $in: orgList.map(o => new mongoose.Types.ObjectId(o)) } };
        const { ids, filters } = devicesDeleteRequest;
        if (ids && filters) {
          throw createError(400, 'Only ids or filters can be specified as a parameter');
        } else if (filters === 'all') {
          // Delete all devices request protection
          logger.debug('Delete All devices request received');
        } else if (filters && (!Array.isArray(filters) || filters.length === 0)) {
          throw createError(400, 'To delete ALL devices please add filters=\'all\' parameter');
        } else if (filters) {
          const matchFilters = getMatchFilters(filters, { allowedKeys: DEVICE_FILTER_ALLOWLIST });
          if (matchFilters.length > 0) {
            query.$and = matchFilters;
          } else {
            throw createError(400, 'There is an error in specified filters');
          }
        } else if (ids) {
          query._id = { $in: ids.map(id => new mongoose.Types.ObjectId(id)) };
        } else {
          throw createError(400, 'Ids or filters must be specified as a parameter');
        }
        delDevices = await devices.find(query).session(session);
        if (delDevices.length === 0) {
          throw createError(400, 'Devices for deletion not found');
        }
        devIds = delDevices.map(d => d._id);
        const tunnelCount = await tunnelsModel.countDocuments({
          $or: [{ deviceA: { $in: devIds } }, { deviceB: { $in: devIds } }],
          isActive: true,
          org: { $in: orgList }
        }).session(session);

        if (tunnelCount > 0) {
          logger.debug('Tunnels found when deleting device',
            { params: { filters }, user: user });
          throw createError(400, 'All devices tunnels must be deleted before deleting devices');
        }

        // remove vrrp that configured on these devices
        const vrrpCount = await vrrp.countDocuments(
          { org: { $in: orgList }, 'devices.device': { $in: devIds } }
        ).session(session);

        if (vrrpCount > 0) {
          if (!removeVrrp) {
            errorData = { errorCodes: [errorCodes.VRRP_INSTALLED_ON_DEVICE] };
            throw createError(400, 'Some devices have VRRP installed');
          }

          await vrrp.updateMany(
            { org: { $in: orgList } },
            { $pull: { devices: { device: { $in: devIds } } } }
          ).session(session);
        }

        const deviceCount = await devices.countDocuments({
          account: delDevices[0].account
        }).session(session);

        const orgCount = await devices.countDocuments({
          account: delDevices[0].account, org: orgList[0]
        }).session(session);

        // Unregister a device (by adding - count)
        await flexibilling.registerDevice({
          account: delDevices[0].account,
          org: orgList[0],
          count: deviceCount,
          orgCount: orgCount,
          increment: -delDevices.length
        }, session);

        // Now we can remove the device
        await devices.deleteMany(query).session(session);
      });

      for (const dev of delDevices) {
        connections.deviceDisconnect(dev.machineId);
      }
      await DevicesService.cleanupDeletedDevicesData(delDevices);

      logger.info('Delete devices by filter success', {
        params: {
          ids: devIds,
          account: delDevices[0].account,
          org: orgList[0]
        }
      });

      return Service.successResponse(null, 204);
    } catch (e) {
      logger.error('Delete devices by filter failed', {
        params: {
          org: orgList ? orgList[0] : 'unknown',
          request: devicesDeleteRequest
        }
      });
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500,
        errorData
      );
    }
  }

  /**
   * Delete device
   *
   * id String Numeric ID of the Device to delete
   * no response value expected for this operation
   **/
  static async devicesIdDELETE ({ id, org, removeVrrp = 'false' }, { user }) {
    let orgList;
    let delDevice;
    let errorData = null;

    try {
      await mongoConns.mainDBwithTransaction(async (session) => {
        orgList = await getAccessTokenOrgList(user, org, true);

        delDevice = await devices.findOne({
          _id: new mongoose.Types.ObjectId(id),
          org: { $in: orgList }
        }).session(session);

        if (!delDevice) {
          throw createError(404, 'Device for deletion not found');
        }

        const tunnelCount = await tunnelsModel.countDocuments({
          $or: [{ deviceA: id }, { deviceB: id }],
          isActive: true,
          org: { $in: orgList }
        }).session(session);

        if (tunnelCount > 0) {
          logger.debug('Tunnels found when deleting device',
            { params: { deviceId: id }, user: user });
          throw createError(400, 'All device tunnels must be deleted before deleting a device');
        }

        // remove vrrp that configured on this device
        // remove vrrp that configured on these devices
        const vrrpCount = await vrrp.countDocuments(
          { org: { $in: orgList }, 'devices.device': id }
        ).session(session);

        if (vrrpCount > 0) {
          if (removeVrrp !== 'true') {
            errorData = { errorCodes: [errorCodes.VRRP_INSTALLED_ON_DEVICE] };
            throw createError(400, 'The selected device has VRRP installed');
          }

          await vrrp.updateMany(
            { org: { $in: orgList } },
            { $pull: { devices: { device: id } } }
          ).session(session);
        }

        const deviceCount = await devices.countDocuments({
          account: delDevice.account
        }).session(session);

        const orgCount = await devices.countDocuments({
          account: delDevice.account, org: orgList[0]
        }).session(session);

        // Unregister a device (by adding -1)
        await flexibilling.registerDevice({
          account: delDevice.account,
          org: orgList[0],
          count: deviceCount,
          orgCount: orgCount,
          increment: -1
        }, session);

        // Now we can remove the device
        await devices.deleteMany({
          _id: id,
          org: { $in: orgList }
        }).session(session);
      });

      connections.deviceDisconnect(delDevice.machineId);
      await DevicesService.cleanupDeletedDevicesData([delDevice]);

      logger.info('Device by ID deleted successfully', {
        params: {
          _id: id.toString(),
          machineId: delDevice.machineId,
          account: delDevice.account,
          org: orgList[0]
        }
      });

      return Service.successResponse(null, 204);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500,
        errorData
      );
    }
  }

  /**
   * Modify device
   *
   * id String Numeric ID of the Device to modify
   * deviceRequest DeviceRequest  (optional)
   * returns Device
   **/
  static async devicesIdPUT (request, { user, server }, response) {
    const { id, org, allowOverlapping, ...rawDeviceRequest } = request;
    const MAX_UPDATE_RETRIES = 3;

    let sessionCopy;
    let errorData = null;

    try {
      if ('policies' in rawDeviceRequest || 'applications' in rawDeviceRequest) {
        return Service.rejectResponse(
          'Policies and applications cannot be changed through device update',
          400
        );
      }

      let orgList;
      let origDevice;
      let updDevice;

      let isNeedToReleasePendingTunnels = false;
      // Hoisted outside mainDBwithTransaction so MongoDB WriteConflict callback retries
      // and inner __v conflict retries both remember the initial interface snapshot.
      // Any interface added to the DB after that initial read is carried forward into
      // deviceRequest.interfaces rather than looking like a client-requested deletion.
      let initialOrigInterfaceIds = null;
      let initialOrigInterfaceDevIds = null;

      // We set closeSession to false since apply uses documents with the session
      // The session is closed at the end of the API
      sessionCopy = await mongoConns.mainDBwithTransaction(async (session) => {
        orgList = await getAccessTokenOrgList(user, org, true);

        for (let attempt = 0; attempt <= MAX_UPDATE_RETRIES; attempt++) {
          const deviceRequest = cloneDeep(rawDeviceRequest);
          isNeedToReleasePendingTunnels = false;
          updDevice = null;

          origDevice = await devices.findOne({
            _id: id,
            org: { $in: orgList }
          })
            .session(session)
            .populate('policies.firewall.policy', '_id name rules')
            .populate('interfaces.pathlabels', '_id name description color type')
            .populate('org')
            .populate({
              path: 'applications.app',
              populate: {
                path: 'appStoreApp'
              }
            });

          if (!origDevice) {
            throw createError(404, 'Device not found');
          }

          if (initialOrigInterfaceIds === null) {
            initialOrigInterfaceIds = new Set(
              (origDevice.interfaces || [])
                .filter(i => i && i._id)
                .map(i => i._id.toString())
            );
            initialOrigInterfaceDevIds = new Set(
              (origDevice.interfaces || [])
                .filter(i => i && i.devId)
                .map(i => i.devId)
            );
          } else if (Array.isArray(deviceRequest.interfaces)) {
            // On any retry (transaction WriteConflict or inner __v mismatch), carry
            // forward every newly discovered interface absent from the initial read
            // so successive conflicts never drop carried-forward rows.
            const reqIds = new Set(
              deviceRequest.interfaces
                .filter(i => i && i._id)
                .map(i => i._id.toString())
            );
            const reqDevIds = new Set(
              deviceRequest.interfaces
                .filter(i => i && i.devId)
                .map(i => i.devId)
            );
            for (const origIfc of origDevice.interfaces) {
              const origIfcId = origIfc._id ? origIfc._id.toString() : null;
              const isNewSinceInitialRead =
                (origIfcId && !initialOrigInterfaceIds.has(origIfcId)) &&
                (!origIfc.devId || !initialOrigInterfaceDevIds.has(origIfc.devId));
              if (isNewSinceInitialRead &&
                !reqIds.has(origIfcId) && (!origIfc.devId || !reqDevIds.has(origIfc.devId))) {
                const plainNewIfc = typeof origIfc.toObject === 'function'
                  ? origIfc.toObject({ minimize: false })
                  : cloneDeep(origIfc);
                deviceRequest.interfaces.push(plainNewIfc);
              }
            }
          }
          const majorVersion = getMajorVersion(origDevice?.versions?.agent);
          const minorVersion = getMinorVersion(origDevice?.versions?.agent);

          const orgId = origDevice.org._id;

          // Don't allow empty device name
          // if the 'name' parameter skipped in the request we use the original value
          if ((!origDevice.name || deviceRequest.hasOwnProperty('name')) && !deviceRequest.name) {
            throw new Error('Device name must be set');
          }

          // Don't allow any changes if the device is not approved
          if (!origDevice.isApproved && !deviceRequest.isApproved) {
          // Exception: name, description, site and isApproved itself may always be
          // submitted. Anything else (interfaces, routing, firewall, etc.) requires
          // the device to be approved first - reject with a clear error instead of
          // silently discarding it, which used to return a false "success" while
          // applying none of the submitted changes.
            const allowedKeys = ['name', 'description', 'site', 'isApproved'];
            const rejectedKeys = Object.keys(deviceRequest).filter(key => !allowedKeys.includes(key));
            if (rejectedKeys.length > 0) {
              throw createError(400,
              `Device must be approved before changing: ${rejectedKeys.join(', ')}`
              );
            }
          }

          // check LAN subnet overlap if updated device is running
          const devStatus = deviceStatus.getDeviceStatus(origDevice.machineId);
          const isRunning = (devStatus && devStatus.state && devStatus.state === 'running');

          const origTunnels = await tunnelsModel.find({
            isActive: true,
            $or: [{ deviceA: origDevice._id }, { deviceB: origDevice._id }]
          }).session(session).lean();

          // Make sure interfaces are not deleted, only modified
          if (Array.isArray(deviceRequest.interfaces)) {
          // Guard against losing an interface's devId (its stable hardware bus
          // address, e.g. a PCI/USB address). All the matching logic below keys
          // interfaces by devId, so a client that submits an interface without
          // echoing back its devId (or with it blanked/nulled) would silently
          // overwrite a previously-valid value on save, permanently breaking
          // that interface's identity. _id is server-assigned and never
          // changes, so use it to recover a dropped/blanked devId before any
          // devId-keyed matching happens.
            const origInterfacesById = keyBy(origDevice.interfaces, (ifc) => ifc._id.toString());
            deviceRequest.interfaces.forEach((updIntf) => {
              if (!updIntf.devId && updIntf._id) {
                const matchById = origInterfacesById[updIntf._id.toString()];
                if (matchById && matchById.devId) {
                  logger.warn('Recovered devId dropped by client for interface update', {
                    params: { deviceId: origDevice._id, interfaceId: updIntf._id, devId: matchById.devId }
                  });
                  updIntf.devId = matchById.devId;
                }
              }
            });

            const interfacesByDevId = keyBy(deviceRequest.interfaces, 'devId');

            // not allowed to assign path labels of a different organization
            let orgPathLabels = await pathLabelsModel.find({ org: orgId }, '_id')
              .session(session).lean();
            orgPathLabels = orgPathLabels.map(pl => pl._id.toString());
            const notAllowedPathLabels = [];
            const linkMonitorIds = new Set();
            const qosPolicyIds = new Set();

            // request interfaces first loop: simple validation of input data
            deviceRequest.interfaces.forEach(ifc => {
              if (ifc.parentDevId) {
                if (majorVersion < 6 || (majorVersion === 6 && minorVersion < 2)) {
                  throw createError(400,
                    'The device does not run the required flexiWAN version for VLAN. ' +
                  'Please remove sub-interfaces or upgrade the device');
                }
                const parentIfc = interfacesByDevId[ifc.parentDevId];
                if (!parentIfc) {
                  logger.error('Unknown parent interface', { params: { ifc } });
                  throw createError(400, `Unknown parent interface ${ifc.parentDevId}`);
                }

                if (ifc.isAssigned && !parentIfc.isAssigned) {
                  throw createError(
                    400,
                  `Assigning a VLAN sub-interface (${ifc.name}) ` +
                  'requires a parent interface to be assigned'
                  );
                }
                // update isAssigned and MTU of the parent for VLAN sub-interfaces
                ifc.isAssigned = parentIfc.isAssigned;
                ifc.mtu = parentIfc.mtu;
              }
              if (ifc.linkMonitor === '') ifc.linkMonitor = null;
              if (ifc.linkMonitor) {
                if (ifc.type !== 'WAN') {
                  throw createError(400, 'Link monitor can only be bound to a WAN interface');
                }
                if (!ifc.isAssigned) {
                  ifc.linkMonitor = null;
                } else {
                  if (!mongoose.isObjectIdOrHexString(ifc.linkMonitor)) {
                    throw createError(400, 'Link monitor not found');
                  }
                  linkMonitorIds.add(ifc.linkMonitor.toString().toLowerCase());
                }
              }
              if (ifc.qosPolicy === '') ifc.qosPolicy = null;
              if (ifc.qosPolicy) {
                if (ifc.type !== 'WAN') {
                  throw createError(400, 'QoS policy can only be bound to a WAN interface');
                }
                if (!ifc.isAssigned) {
                  ifc.qosPolicy = null;
                } else {
                  if (!mongoose.isObjectIdOrHexString(ifc.qosPolicy)) {
                    throw createError(400, 'QoS policy not found');
                  }
                  qosPolicyIds.add(ifc.qosPolicy.toString().toLowerCase());
                }
              }
              if (ifc.isAssigned && ifc.type === 'WAN' && ifc.bandwidthMbps) {
                const { tx, rx } = ifc.bandwidthMbps;
                if (+tx < 0.5 || +rx < 0.5) {
                  throw createError(400, `${ifc.name} Bandwidth value must be greater than 0.5 Mbps`);
                }
              }
              if (Array.isArray(ifc.pathlabels)) {
                // The API accepts IDs as well as populated labels. The diff expects _id.
                ifc.pathlabels = ifc.pathlabels.map(pl => {
                  const label = typeof pl === 'string' ? { _id: pl } : pl;
                  if (!orgPathLabels.includes(label?._id?.toString())) {
                    notAllowedPathLabels.push(pl);
                  }
                  return label;
                });
              }
            });

            const LinkMonitors = require('../models/linkMonitors');
            for (const id of linkMonitorIds) {
              if (!await LinkMonitors.exists({ _id: id, org: { $in: orgList } })) {
                throw createError(400, 'Link monitor not found');
              }
            }

            const QosPolicies = require('../models/qosPolicies');
            for (const id of qosPolicyIds) {
              if (!await QosPolicies.exists({ _id: id, org: { $in: orgList } })) {
                throw createError(400, 'QoS policy not found');
              }
            }

            if (notAllowedPathLabels.length) {
              logger.error('Not allowed path labels', { params: { notAllowedPathLabels } });
              throw createError(400, 'Not allowed to assign path labels of a different organization');
            };

            // original interfaces loop: removed, unassigned and modified interfaces validation
            const origInterfacesByDevId = {};
            for (const origIntf of origDevice.interfaces) {
              origInterfacesByDevId[origIntf.devId] = origIntf;
              const updIntf = interfacesByDevId[origIntf.devId];
              if (!updIntf && (!origIntf.parentDevId || origIntf.locked)) {
              // we allow to remove only not locked sub-interfaces
                logger.error('Not allowed to remove interfaces', { params: { origIntf } });
                throw createError(400, 'Not allowed to remove interfaces');
              };
              const ifcType = !updIntf
                ? 'Removed'
                : updIntf.isAssigned ? updIntf.type : 'Unassigned';

              // Check tunnels connectivity and static routes for removed or modified interfaces
              if (origIntf.isAssigned) {
                const interfaceRemoved = !updIntf || !updIntf.isAssigned;
                if ((interfaceRemoved || !['LAN', 'WAN'].includes(updIntf.type)) &&
                Array.isArray(deviceRequest.staticroutes) &&
                (deviceRequest.staticroutes.some(r => r.ifname === origIntf.devId))) {
                // eslint-disable-next-line max-len
                  throw new Error(`${ifcType} interface ${origIntf.name} used by existing static routes, please delete related static routes before`);
                }
                const hasTunnels = origTunnels.some(({ interfaceA, interfaceB }) => {
                  return interfaceA.toString() === origIntf._id.toString() ||
                  (interfaceB && interfaceB.toString() === origIntf._id.toString());
                });
                if (hasTunnels && (interfaceRemoved || updIntf.type !== 'WAN')) {
                // eslint-disable-next-line max-len
                  throw new Error(`${ifcType} interface ${origIntf.name} used by existing tunnels, please delete related tunnels before`);
                }
              }

              // check firewall rules
              if (deviceRequest.firewall) {
                let hasInbound = false;
                let hasOutbound = false;
                for (const rule of deviceRequest.firewall.rules) {
                  if (rule.direction === 'inbound') {
                    if (rule.classification.destination.ipProtoPort.interface === origIntf.devId) {
                      hasInbound = true;
                    }
                  }
                  if (rule.direction === 'outbound') {
                    if (rule.interfaces.includes(origIntf.devId)) {
                      hasOutbound = true;
                    }
                  }
                }
                if (updIntf && origIntf.type !== updIntf.type) {
                  if (hasInbound && updIntf.type !== 'WAN') {
                    throw createError(400,
                    `WAN interface ${origIntf.name} \
                    has firewall rules. Please remove rules before modifying.`
                    );
                  }
                  if (hasOutbound && updIntf.type !== 'LAN') {
                    throw createError(400,
                    `LAN Interface ${origIntf.name} \
                    has firewall rules. Please remove rules before modifying.`
                    );
                  }
                }
                if ((hasOutbound || hasInbound) && (!updIntf || !updIntf.isAssigned)) {
                  throw createError(400,
                  `${ifcType} interface ${origIntf.name} configured with firewall rules. \
                  Please delete related rules before`
                  );
                }
                if (hasOutbound && updIntf.type !== 'LAN') {
                  throw createError(400,
                  `${updIntf.type} interface ${origIntf.name} configured with outbound rules. \
                  Outbound rules are allowed on LAN only.`
                  );
                }
                if (hasInbound && updIntf.type !== 'WAN') {
                  throw createError(400,
                  `${updIntf.type} interface ${origIntf.name} configured with inbound rules. \
                  Inbound rules are allowed on WAN only.`
                  );
                }
              }
            };

            // prepare request interfaces loop
            deviceRequest.interfaces = deviceRequest.interfaces.map(updIntf => {
              const origIntf = origInterfacesByDevId[updIntf.devId];
              // these parameters can be empty in case of DHCP or TRUNK interface
              updIntf.IPv4 = updIntf.IPv4 || '';
              updIntf.IPv4Mask = updIntf.IPv4Mask || '';
              updIntf.gateway = updIntf.gateway || '';
              // to prevent overlap and other validation issues IPv4 should be empty
              if (updIntf.isAssigned && updIntf.type === 'TRUNK') {
                updIntf.IPv4 = '';
                updIntf.IPv4Mask = '';
                updIntf.gateway = '';
              }

              if (origIntf) {
              // Preserve the stored server-assigned _id for existing interfaces matched
              // by devId so clients omitting or altering _id do not break downstream
              // _id-keyed assignment diffs (e.g. true->false unassignment in modifyDevice).
                if (origIntf._id !== undefined && origIntf._id !== null) {
                  updIntf._id = origIntf._id;
                }

                // if the user disabled the STUN for this interface
                // we release the high rate blockage if exists
                const isStunDisabledNow = origIntf.useStun === true && updIntf.useStun === false;

                // if the user changed the static IP/port for this interface
                // we release the high rate blockage if exists
                let isStaticPublicInfoChanged = false;
                if (updIntf.useStun === false) {
                  const isPublicPortChanged = origIntf.PublicPort !== updIntf.PublicPort;
                  const isPublicIpChanged = origIntf.PublicIP !== updIntf.PublicIP;
                  if (isPublicPortChanged || isPublicIpChanged) {
                    isStaticPublicInfoChanged = true;
                  }
                }

                // if the user changed the portForwarding option
                // we release the high rate blockage if exists
                const isPortForwardingChanged =
                origIntf.useFixedPublicPort !== updIntf.useFixedPublicPort;

                if (isStunDisabledNow || isStaticPublicInfoChanged || isPortForwardingChanged) {
                  isNeedToReleasePendingTunnels = true;
                }

                // Public port and NAT type is assigned by system only
                updIntf.PublicPort = updIntf.useStun
                  ? origIntf.PublicPort
                  : configs.get('tunnelPort');
                updIntf.NatType = updIntf.useStun ? origIntf.NatType : 'Static';
                updIntf.internetAccess = origIntf.internetAccess;
                updIntf.linkStatus = origIntf.linkStatus;
                // Device type is assigned by system only
                updIntf.deviceType = origIntf.deviceType;

                // This field is set by changed to true by events logic only
                updIntf.hasIpOnDevice = origIntf.hasIpOnDevice;

                // Inventory capability flags are system-managed; preserve stored values
                // so payloads omitting or altering them cannot reset non-VPP/unassignable flags.
                updIntf.assignable = origIntf.assignable !== undefined ? origIntf.assignable : true;
                updIntf.vppManaged = origIntf.vppManaged !== undefined ? origIntf.vppManaged : true;

                if (updIntf.isAssigned && updIntf.assignable === false) {
                  throw createError(400, `Interface ${origIntf.name} is not assignable`);
                }

                if (updIntf.isAssigned) {
                // interface is assigned, check if removed path labels not used by any tunnel
                  const pathlabels = (Array.isArray(updIntf.pathlabels))
                    ? updIntf.pathlabels.map(p => p._id.toString())
                    : [];
                  const remLabels = (Array.isArray(origIntf.pathlabels))
                    ? origIntf.pathlabels.filter(
                      p => !pathlabels.includes(p._id.toString())
                    )
                    : [];
                  if (remLabels.length > 0) {
                    const hasTunnels = origTunnels.some(({ interfaceA, interfaceB, pathlabel }) => {
                      return (interfaceA.toString() === origIntf._id.toString() ||
                      (interfaceB && interfaceB.toString() === origIntf._id.toString())) &&
                      remLabels.some(p => p._id.toString() === pathlabel?.toString());
                    });
                    if (hasTunnels) {
                      // eslint-disable-next-line max-len
                      throw createError(400, 'Removed label used by existing tunnels, please delete related tunnels before');
                    }
                  }
                }

                // Unassigned interfaces are not controlled from manage
                // we only get these parameters from the device itself.
                // It might be that the IP of the LTE interface is changed when a user
                // changes the unassigned LTE configuration.
                // In this case, we don't want to throw the below error
                if (isUnmanagedInterfaceChange(origIntf, updIntf)) {
                  throw createError(400,
                    `Interface ${origIntf.name} is not managed by FlexiManage (unassigned). ` +
                    'Enable "Assigned" or change the IP on the device; ' +
                    'FlexiManage cannot modify it.'
                  );
                }
                // Not allowed to modify parameters of PPPoE interfaces
                if (updIntf.deviceType === 'pppoe') {
                  if ((updIntf.IPv4 && updIntf.IPv4 !== origIntf.IPv4) ||
                  (updIntf.IPv4Mask && updIntf.IPv4Mask !== origIntf.IPv4Mask) ||
                  (updIntf.hasOwnProperty('dhcp') && updIntf.dhcp !== 'yes') ||
                  (updIntf.hasOwnProperty('metric') && updIntf.metric !== origIntf.metric) ||
                  (updIntf.hasOwnProperty('mtu') && updIntf.mtu !== origIntf.mtu) ||
                  (updIntf.gateway && updIntf.gateway !== origIntf.gateway)) {
                    throw createError(400,
                    `Not allowed to modify parameters of PPPoE interfaces (${origIntf.name})`
                    );
                  }
                  // For PPPoE interfaces we use linux network parameters
                  updIntf.IPv4 = origIntf.IPv4;
                  updIntf.IPv4Mask = origIntf.IPv4Mask;
                  updIntf.gateway = origIntf.gateway;
                  updIntf.dhcp = 'yes';
                  updIntf.metric = origIntf.metric;
                  updIntf.mtu = origIntf.mtu;
                };
                // For unasigned and non static interfaces we use linux network parameters
                if (!updIntf.isAssigned || updIntf.dhcp === 'yes') {
                  updIntf.IPv4 = origIntf.IPv4;
                  updIntf.IPv4Mask = origIntf.IPv4Mask;
                  updIntf.gateway = origIntf.gateway;
                };
                // don't update metric on an unassigned interface,
                // except lte interface because we enable lte connection on it,
                // hence we need the metric fo it
                if (!updIntf.isAssigned && updIntf.deviceType !== 'lte') {
                  if (updIntf.metric && updIntf.metric !== origIntf.metric) {
                    throw createError(400,
                    `Changing metric of unassigned interfaces (${origIntf.name}) is not allowed`
                    );
                  }
                  updIntf.metric = origIntf.metric;
                };
                // don't update MTU on an unassigned interface,
                if (!updIntf.isAssigned && updIntf.mtu && updIntf.mtu !== origIntf.mtu) {
                  throw createError(400,
                  `Changing MTU of unassigned interfaces (${origIntf.name}) is not allowed`
                  );
                }

                if (updIntf.isAssigned !== origIntf.isAssigned ||
                updIntf.type !== origIntf.type ||
                updIntf.dhcp !== origIntf.dhcp ||
                updIntf.IPv4 !== origIntf.IPv4 ||
                updIntf.IPv4Mask !== origIntf.IPv4Mask ||
                updIntf.gateway !== origIntf.gateway
                ) {
                  updIntf.modified = true;
                }
              } else {
              // only allow to add sub-interfaces
                if (!updIntf.parentDevId) {
                  logger.error('Not allowed to add interfaces', { params: { updIntf } });
                  throw createError(400, 'Not allowed to add interfaces');
                }
                // remove _id for added or modified VLAN interfaces
                delete updIntf._id;
                updIntf.locked = false;
              }

              // check interface specific validation
              if (updIntf?.qosPolicy) {
                const { valid, err } = validateQOSPolicy([origDevice]);
                if (!valid) {
                  throw new Error(err);
                }
              }

              // Preserve stored OSPF key when omitted in an update and ignore read-only keyConfigured.
              const origOspf = origIntf && origIntf.ospf ? plainSubdoc(origIntf.ospf) : {};
              if (updIntf.ospf && typeof updIntf.ospf === 'object') {
                const { keyConfigured: _ignoredKeyConfigured, ...ospfUpdate } = updIntf.ospf;
                if (ospfUpdate.key === undefined) {
                  delete ospfUpdate.key;
                }
                updIntf.ospf = {
                  ...origOspf,
                  ...ospfUpdate
                };
              } else if (origIntf && origIntf.ospf) {
                updIntf.ospf = { ...origOspf };
              }

              // don't allow set OSPF keyID without key and vise versa
              const keyId = updIntf.ospf?.keyId;
              const key = updIntf.ospf?.key;
              if ((keyId && !key) || (!keyId && key)) {
                throw createError(400,
                `(${updIntf.name}) Not allowed to save OSPF key ID without key and vice versa`
                );
              }

              if (updIntf.isAssigned && updIntf.routing === 'BGP' && !deviceRequest.bgp?.enable) {
                throw createError(400,
                  `Can't set BGP on ${updIntf.name}. ` +
                  'BGP is disabled, please configure BGP from routing settings first'
                );
              }

              if (updIntf.isAssigned && updIntf.type === 'WAN') {
                const dhcp = updIntf.dhcp;
                const servers = updIntf.dnsServers;
                const domains = updIntf.dnsDomains;

                // Prevent static IP without dns servers
                if (dhcp === 'no' && servers.length === 0) {
                  throw createError(400, `DNS ip address is required for ${updIntf.name}`);
                }

                // Prevent override dhcp DNS info without dns servers
                if (dhcp === 'yes' && !updIntf.useDhcpDnsServers && servers.length === 0) {
                  throw createError(400, `DNS ip address is required for ${updIntf.name}`);
                }

                const isValidIpList = servers.every(ip => net.isIPv4(ip));
                if (!isValidIpList) {
                  throw createError(400, `DNS ip addresses are not valid for (${updIntf.name})`);
                }

                const isValidDomainList = domains.every(domain => {
                  return validator.isFQDN(domain, { require_tld: false });
                });
                if (!isValidDomainList) {
                  throw createError(400, `DNS domain list is not valid for (${updIntf.name})`);
                }
              }
              return updIntf;
            });

            await DevicesService.validateVrrp(orgId, origDevice._id, interfacesByDevId);
          };

          // add device id to device request
          const deviceToValidate = {
            ...deviceRequest,
            org: origDevice.org,
            _id: origDevice._id
          };
          // unspecified 'interfaces' are allowed for backward compatibility of some integrations
          if (!deviceToValidate.interfaces) {
            deviceToValidate.interfaces = origDevice.interfaces;
          }

          // Map dhcp config if needed
          if (Array.isArray(deviceRequest.dhcp)) {
            deviceRequest.dhcp = deviceRequest.dhcp.map(d => {
            // ensure useHostNameAsDhcpOption is passed with boolean value
              d.macAssign = d.macAssign.map(m => {
                return {
                  ...m,
                  useHostNameAsDhcpOption: !!m.useHostNameAsDhcpOption
                };
              });

              const ifc = deviceRequest.interfaces.find(i => i.devId === d.interface);
              if (!ifc) return d;

              const origIfc = origDevice.interfaces.find(i => i.devId === ifc.devId);
              if (!origIfc) return d;

              if (origIfc.IPv4 === '' || origIfc.IPv4Mask === '') return d;

              const origIp = `${origIfc.IPv4}/${origIfc.IPv4Mask}`;

              const oldBridges = getBridges(origDevice.interfaces);
              const newBridges = getBridges(deviceRequest.interfaces);

              // ********************************************************* //
              // The following checks are relate to the bridged interface
              // if the orig interface wasn't in a bridge, skip the checks
              // ********************************************************* //
              if (!(origIp in oldBridges)) {
                return d;
              }

              // if the interface is going to be unassigned now but it was assigned
              // we check if we can re-associate the dhcp to another assigned interface in the bridge.
              // For example: eth3, eth4, eth5 was in a bridge and dhcp was configured to eth3.
              // now, the user unassigned the eth3. In this case we re-associate the dhcp to the eth4.
              if (!ifc.isAssigned && origIfc.isAssigned && origIp in newBridges) {
                const reassociatedBridgedIfc = newBridges[origIp][0];
                if (reassociatedBridgedIfc) {
                  return { ...d, interface: reassociatedBridgedIfc };
                }
              }

              // if the IP of the interface is changed and its going to be removed from the bridge,
              // we check if we can re-associate the dhcp to one of the existing
              // bridged interfaces.
              // For example: eth3, eth4 and eth5 was in a bridge and dhcp was configured to eth3.
              // now, the user changed the eth3 IP. In this case we re-associate the dhcp to the eth4.
              if (ifc.isAssigned && ifc.IPv4 !== origIfc.IPv4 && origIp in newBridges) {
                const reassociatedBridgedIfc = newBridges[origIp][0];
                if (reassociatedBridgedIfc) {
                  return { ...d, interface: reassociatedBridgedIfc };
                }
              }

              return d;
            });

            // Verify there is no DHCP interfaces duplication
            const uniqInterfaces = uniqBy(deviceRequest.dhcp, 'interface');
            if (uniqInterfaces.length !== deviceRequest.dhcp.length) {
              throw new Error('Multiple DHCP for the same interface not allowed');
            }

            // validate DHCP info if it exists
            for (const dhcpRequest of deviceRequest.dhcp) {
              DevicesService.validateDhcpRequest(deviceToValidate, dhcpRequest);
            }
          }

          if (deviceRequest?.bgp?.enable) {
            if (majorVersion < 5 || (majorVersion === 5 && minorVersion < 3)) {
              throw createError(400,
                'The device does not run the required flexiWAN version for BGP. ' +
              'Please disable BGP or upgrade the device');
            }
          } else {
          // if bgp disabled, make sure no tunnel created with BGP on this device
            if (origTunnels.some(t => t?.advancedOptions?.routing === 'bgp')) {
              throw createError(400,
                'BGP cannot be disabled because there are tunnels created with BGP ' +
              'routing protocol. Please delete them first');
            }
          }

          // validate static routes
          if (Array.isArray(deviceRequest.staticroutes)) {
          // if route is via a pending tunnel, set it as pending
            const incompleteTunnels = origTunnels.filter(t => t.isPending);
            const interfacesWithoutIp = deviceToValidate.interfaces.filter(i => i.IPv4 === '');

            deviceRequest.staticroutes = deviceRequest.staticroutes.map(s => {
            // if _id exists in the orig device object - dont allow to change the pending fields
              const origRoute = origDevice.staticroutes.find(
                os => s._id && os._id.toString() === s._id);
              if (origRoute) {
                s.isPending = origRoute.isPending;
                s.pendingReason = origRoute.pendingReason;
                s.pendingTime = origRoute.pendingTime;
              }

              for (const t of incompleteTunnels) {
                const { ip1, ip2 } = generateTunnelParams(t.num, origDevice.org.tunnelRange);
                if (ip1 === s.gateway || ip2 === s.gateway) {
                  s.isPending = true;
                  s.pendingType = pendingTypes.tunnelIsPending;
                  s.pendingReason = getReason(s.pendingType, t.num);
                  s.pendingTime = new Date();
                  return s;
                }
              }

              // don't set as pending for old version since we don't sent the IP for bridged interface
              if (majorVersion >= 5) {
                for (const ifc of interfacesWithoutIp) {
                  if (ifc.IPv4 === s.gateway) {
                    s.isPending = true;
                    s.pendingType = pendingTypes.interfaceHasNoIp;
                    s.pendingReason = getReason(s.pendingType, ifc.name, origDevice.name);
                    s.pendingTime = new Date();
                    return s;
                  }
                }
              }

              return s;
            });

            if (deviceRequest?.advancedRouting?.custom) {
              const advancedRoutingVersion = '6.3.30';
              if (!isVersionGreaterEquals(origDevice?.versions?.agent, advancedRoutingVersion)) {
                throw createError(
                  400,
                `Upgrade to ${advancedRoutingVersion} for advanced routing`
                );
              }
            }

            const staticRoutesUniqueKeys = {};
            for (const route of deviceRequest.staticroutes) {
              const { valid, err } = validateStaticRoute(deviceToValidate, origTunnels, route);
              if (!valid) {
                logger.warn('Wrong static route parameters',
                  {
                    params: { route, err }
                  });
                throw createError(400, err);
              }
              const staticRouteKey = `${route.destination} via ${route.gateway}`;
              if (staticRoutesUniqueKeys.hasOwnProperty(staticRouteKey)) {
                const errorMsg = `Duplicated static routes detected: ${staticRouteKey}`;
                logger.warn(errorMsg, { params: { route } });
                throw createError(400, errorMsg);
              }
              staticRoutesUniqueKeys[staticRouteKey] = true;
            }
          }

          // Don't allow to modify/assign/unassign
          // interfaces that are assigned with DHCP
          if (Array.isArray(deviceRequest.interfaces)) {
            let dhcp = [...origDevice.dhcp];
            if (Array.isArray(deviceRequest.dhcp)) {
            // check only for the remaining dhcp configs
              dhcp = dhcp.filter(orig =>
                deviceRequest.dhcp.find(upd => orig.interface === upd.interface)
              );
            }
            const modifiedInterfaces = deviceRequest.interfaces
              .filter(intf => intf.modified)
              .map(intf => {
                return {
                  devId: intf.devId,
                  type: intf.type,
                  addr: intf.IPv4 && intf.IPv4Mask ? `${intf.IPv4}/${intf.IPv4Mask}` : '',
                  gateway: intf.gateway
                };
              });
            const { valid, err } = validateDhcpConfig(
              { ...origDevice.toObject(), dhcp },
              modifiedInterfaces
            );
            if (!valid) {
              logger.warn('Device update failed',
                {
                  params: { device: deviceRequest, err }
                });
              throw createError(400, err);
            }
          }

          // make sure that system rules not deleted or modified
          const origSystemRules = (origDevice.firewall && Array.isArray(origDevice.firewall.rules))
            ? origDevice.firewall.rules.filter(r => r.system)
            : [];
          if ('firewall' in deviceRequest && Array.isArray(deviceRequest.firewall.rules)) {
            for (const origSystemRule of origSystemRules) {
              const origId = origSystemRule._id.toString();
              const idx = deviceRequest.firewall.rules.findIndex(r => r._id === origId);
              if (idx === -1) {
              // system rule doesn't exist in the incoming rules
                throw new Error('Firewall system rule cannot be deleted');
              } else {
              // system rule cannot be modified but disabled/enabled only.
              // set it back to the orig rule except of the "enabled" field
                deviceRequest.firewall.rules[idx] = {
                  ...origSystemRule.toObject(),
                  enabled: deviceRequest.firewall.rules[idx].enabled
                };
              }
            }

            for (const newRule of deviceRequest.firewall.rules) {
            // prevent user to set negative value for non system rule
              if (!newRule.system && newRule.priority < 0) {
                throw new Error('A user\'s firewall rule cannot have a priority lower than 0');
              }

              if (!newRule._id) {
              // don't allow to create new rule as system rule
                if (newRule.system) {
                  throw new Error('A system rule cannot be created by a user');
                }
              } else {
              // don't allow to change existing user rule to a system rule
                const newRuleId = newRule._id.toString();
                if (newRule.system && !origSystemRules.some(o => newRuleId === o._id.toString())) {
                  throw new Error('A system rule cannot be created by a user');
                }
              }
            };
          } else if ('firewall' in deviceRequest && origSystemRules.length > 0) {
          // there are system rules in the origDevice,
          // but incoming modified device has no system rules
            throw new Error('Firewall system rule cannot be deleted');
          }

          // Need to validate device specific rules combined with global policy rules
          if (deviceToValidate.firewall) {
            deviceToValidate.policies = {
              firewall: origDevice.policies.firewall.toObject()
            };
          }

          // don't  allow to change "versions", "cpuInfo" or "distro"
          deviceToValidate.versions = origDevice.versions;
          deviceToValidate.cpuInfo = getCpuInfo(origDevice.cpuInfo);
          deviceToValidate.distro = origDevice.distro;
          deviceRequest.cpuInfo = deviceToValidate.cpuInfo;

          const { valid, err, errCode = null } = await validateDevice(
            deviceToValidate,
            origDevice.org,
            isRunning,
            allowOverlapping,
            origDevice
          );

          if (!valid) {
            logger.warn('Device update failed',
              {
                params: { device: deviceRequest, devStatus, err }
              });
            if (errCode) {
              errorData = { errorCodes: [errCode] };
            }
            throw createError(400, err);
          }

          preserveBgpPasswords(deviceRequest.bgp, origDevice.bgp);

          // TBD: Remove these fields from the yaml PUT request
          delete deviceRequest.machineId;
          delete deviceRequest.org;
          delete deviceRequest.hostname;
          delete deviceRequest.ipList;
          delete deviceRequest.fromToken;
          delete deviceRequest.deviceToken;
          delete deviceRequest.state;
          delete deviceRequest.emailTokens;
          delete deviceRequest.defaultAccount;
          delete deviceRequest.defaultOrg;
          delete deviceRequest.sync;
          delete deviceRequest.account;
          delete deviceRequest.versions;
          delete deviceRequest.__v;

          const versionFilter = typeof origDevice.__v === 'number'
            ? origDevice.__v
            : { $exists: false };

          updDevice = await devices.findOneAndUpdate(
            { _id: id, org: { $in: orgList }, __v: versionFilter },
            { $set: deviceRequest, $inc: { __v: 1 } },
            { new: true, upsert: false, runValidators: true }
          )
            .session(session)
          // should be populated exactly as devicesIdGet response
            .populate('interfaces.pathlabels', '_id name description color type')
            .populate('policies.firewall.policy', '_id name description rules')
            .populate('policies.multilink.policy', '_id name description')
            .populate('policies.qos.policy', '_id name description')
            .populate('org')
            .populate({
              path: 'applications.app',
              populate: {
                path: 'appStoreApp'
              }
            });

          if (updDevice) {
            break;
          }
        }

        if (!updDevice) {
          throw createError(409, 'Device was modified concurrently, please retry');
        }
      }, false);

      // Run externally visible connection side effects only after the transaction
      // commits so WriteConflict retries or aborted updates never reset state or
      // disconnect devices prematurely.
      const committedMachineId = updDevice.machineId || origDevice.machineId;
      connections.devices.updateDeviceInfo(committedMachineId, 'reconfig', '');
      if (rawDeviceRequest.isApproved === false && updDevice.isApproved === false) {
        connections.deviceDisconnect(committedMachineId);
      }

      // If the change made to the device fields requires a change on the
      // device itself, add a 'modify' job to the device's queue.
      const wasApproved = origDevice.isApproved;
      const isApproved = updDevice.isApproved;

      let modifyDevResult = { ids: [] };

      if (wasApproved || isApproved) {
        // if the device was not approved before then send a full sync job with updated parameters
        const method = wasApproved ? 'modify' : 'sync';
        const opDevices = wasApproved
          ? [origDevice]
          : [{ ...updDevice.toObject(), org: orgList[0] }];
        const applyData = wasApproved ? { org: orgList[0], newDevice: updDevice } : null;

        modifyDevResult = await dispatcher.apply(opDevices, method, user, applyData);
      }

      if (isNeedToReleasePendingTunnels) {
        const released = await releasePublicAddrLimiterBlockage(updDevice);
        if (released) {
          await activatePendingTunnelsOfDevice(updDevice);
        }
      }

      const status = modifyDevResult.ids.length > 0 ? 202 : 200;
      DevicesService.setLocationHeader(server, response, modifyDevResult.ids, orgList[0]);
      const deviceObj = await DevicesService.selectDeviceParams(updDevice);
      return Service.successResponse(deviceObj, status);
    } catch (e) {
      logger.error('update device failed', { params: { message: e.message, stack: e.stack } });
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500,
        errorData
      );
    } finally {
      if (sessionCopy) sessionCopy.endSession();
    }
  }

  static async validateVrrp (orgId, deviceId, interfacesByDevId) {
    const deviceVrrps = await Vrrp.aggregate([
      [
        { $match: { org: orgId, 'devices.device': deviceId } },
        { $unwind: { path: '$devices' } },
        { $match: { 'devices.device': deviceId } },
        {
          $project: {
            virtualRouterId: 1,
            virtualIp: 1,
            interface: '$devices.interface',
            trackInterfacesMandatory: '$devices.trackInterfacesMandatory',
            trackInterfacesOptional: '$devices.trackInterfacesOptional'
          }
        }
      ]
    ]).allowDiskUse(true);

    for (const deviceVrrp of deviceVrrps) {
      const ifc = interfacesByDevId[deviceVrrp.interface];
      if (!ifc) {
        throw createError(
          400,
          'There is VRRP configured on this device. ' +
          'Please remove it first before changing interfaces'
        );
      }

      if (ifc.type !== 'LAN') {
        throw createError(
          400,
          `The interface ${ifc.name} has VRRP on it. Interface must be LAN`
        );
      }

      if (!ifc.IPv4 || !ifc.IPv4Mask) {
        throw createError(
          400,
          `The interface ${ifc.name} has VRRP on it. IP must be configured on the interface`
        );
      }

      if (!ifc.isAssigned) {
        throw createError(
          400,
          `The interface ${ifc.name} has VRRP on it. Interface must be assigned`
        );
      }

      const ip = `${ifc.IPv4}/${ifc.IPv4Mask}`;
      if (!cidr.overlap(ip, `${deviceVrrp.virtualIp}/32`)) {
        throw createError(
          400,
          `The interface ${ifc.name} has VRRP on it. ` +
          `The IP ${ip} must ` +
          `overlap with the VRRP virtual IP ${deviceVrrp.virtualIp}`
        );
      }

      if (isLocalOrBroadcastAddress(deviceVrrp.virtualIp, ifc.IPv4Mask)) {
        throw createError(
          400,
          `The VRRP group ${deviceVrrp.virtualRouterId} virtual IP ${deviceVrrp.virtualIp} ` +
          `defined on ${ifc.name} must not be broadcast or local address`
        );
      }

      const tracked = [
        ...deviceVrrp.trackInterfacesOptional,
        ...deviceVrrp.trackInterfacesMandatory
      ];
      for (const trackIfc of tracked) {
        const ifc = interfacesByDevId[trackIfc];
        if (!ifc) {
          throw createError(
            400,
            'There is VRRP track interface configured on this device. ' +
            'Please remove it first before changing interfaces'
          );
        }

        if (!ifc.isAssigned) {
          throw createError(
            400,
            `The interface ${ifc.name} has configured as tracked interface in VRRP group. ` +
            'Interface must be assigned'
          );
        }
      }
    }
  }

  /**
   * Retrieve device routes information
   *
   * id String Numeric ID of the Device to fetch information about
   * offset Integer The number of items to skip before starting to collect the result set (optional)
   * limit Integer The numbers of items to return (optional)
   * returns List
   **/
  static async devicesIdRoutesGET ({ id, org, offset, limit }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.find({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!device || device.length === 0) {
        return Service.rejectResponse('Device not found', 404);
      }

      if (!connections.isConnected(device[0].machineId)) {
        return Service.successResponse({
          error: null,
          deviceStatus: 'disconnected',
          osRoutes: [],
          vppRoutes: []
        });
      }

      const deviceOsRoutes = await connections.deviceSendMessage(
        null,
        device[0].machineId,
        { entity: 'agent', message: 'get-device-os-routes' },
        60000 // specific timeout for the get OS routes message (60 sec)
      );

      if (!deviceOsRoutes.ok) {
        logger.error('Failed to get device routes', {
          params: {
            deviceId: id,
            response: deviceOsRoutes.message
          },
          req: null
        });
        return Service.rejectResponse('Failed to get device routes');
      }
      const response = {
        error: null,
        deviceStatus: 'connected',
        osRoutes: deviceOsRoutes.message,
        vppRoutes: []
      };
      return Service.successResponse(response);
    } catch (e) {
      return DevicesService.handleRequestError(e,
        { deviceStatus: 'connected', osRoutes: [], vppRoutes: [] });
    }
  }

  /**
   * Retrieve device static routes information
   *
   * id String Numeric ID of the Device to fetch information about
   * offset Integer The number of items to skip before starting to collect the result set (optional)
   * limit Integer The numbers of items to return (optional)
   * returns StaticRoute
   **/
  static async devicesIdStaticroutesGET ({ id, org, offset, limit }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const deviceObject = await devices.find({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!deviceObject || deviceObject.length === 0) {
        return Service.rejectResponse('Device not found', 404);
      }

      const device = deviceObject[0];
      let routes = [];

      if (device.staticroutes.length) {
        routes = device.staticroutes;
      }

      routes = routes.map(value => {
        return {
          _id: value.id,
          destination: value.destination,
          gateway: value.gateway,
          ifname: value.ifname,
          metric: value.metric,
          status: value.status,
          redistributeViaOSPF: value.redistributeViaOSPF
        };
      });
      return Service.successResponse(routes);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Delete static route
   *
   * id String Numeric ID of the Device
   * route String Numeric ID of the Route to delete
   * no response value expected for this operation
   **/
  static async devicesIdStaticroutesRouteDELETE ({ id, org, route }, { user, server }, response) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const device = await devices.findOne(
        {
          _id: new mongoose.Types.ObjectId(id),
          org: { $in: orgList }
        }
      );

      if (!device) {
        return Service.rejectResponse('Device not found', 404);
      }

      if (!device.staticroutes || !Array.isArray(device.staticroutes)) {
        return Service.rejectResponse('Static route not found', 404);
      }

      const deleteRoute = device.staticroutes.filter((s) => {
        return (s.id === route);
      });
      if (deleteRoute.length !== 1) {
        return Service.rejectResponse('Static route not found', 404);
      }

      const copy = Object.assign({}, deleteRoute[0].toObject());
      copy.org = orgList[0];
      copy.method = 'staticroutes';
      copy._id = route;
      copy.action = 'del';
      const { ids } = await dispatcher.apply(device, copy.method, user, copy);
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      return Service.successResponse(null, 204);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Create new static route
   *
   * id String Numeric ID of the Device
   * staticRouteRequest StaticRouteRequest  (optional)
   * returns DeviceStaticRouteInformation
   **/
  static async devicesIdStaticroutesPOST (request, { user, server }, response, options = {}) {
    const { id, org, staticRouteRequest } = request;
    const requireApproved = Boolean(options && options.requireApproved);
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      let device = await devices.findOne({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      }).populate('org', 'tunnelRange');
      if (!device) {
        return Service.rejectResponse('Device not found', 404);
      }
      if (requireApproved) {
        if (!device.isApproved) {
          return Service.rejectResponse('Device must be first approved', 409);
        }
      } else if (!device.isApproved && !staticRouteRequest.isApproved) {
        return Service.rejectResponse('Device must be first approved', 400);
      }

      // eslint-disable-next-line new-cap
      const route = new staticroutes({
        destination: staticRouteRequest.destination,
        gateway: staticRouteRequest.gateway,
        ifname: staticRouteRequest.ifname,
        metric: staticRouteRequest.metric
      });

      const error = route.validateSync();
      if (error) {
        logger.warn('static route validation failed',
          {
            params: { staticRouteRequest, error }
          });
        throw new Error(error.message);
      }

      const tunnels = await tunnelsModel.find({
        isActive: true,
        $or: [{ deviceA: device._id }, { deviceB: device._id }]
      }, { num: 1 });
      const { valid, err } = validateStaticRoute(device, tunnels, route);
      if (!valid) {
        logger.warn('Adding a new static route failed',
          {
            params: { staticRouteRequest, err }
          });
        throw new Error(err);
      }

      const updateFilter = requireApproved
        ? { _id: device._id, org: options.expectedOrg, isApproved: true }
        : { _id: device._id };

      device = await devices.findOneAndUpdate(
        updateFilter,
        {
          $push: {
            staticroutes: route
          }
        },
        { new: true, runValidators: true }
      );
      if (requireApproved && !device) {
        return Service.rejectResponse('Device is not approved or out of scope', 409);
      }

      const copy = Object.assign({}, staticRouteRequest);
      copy.org = orgList[0];
      copy.method = 'staticroutes';
      copy._id = route.id;
      const { ids } = await dispatcher.apply(device, copy.method, user, copy);
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      const result = {
        _id: route._id.toString(),
        gateway: route.gateway,
        destination: route.destination,
        ifname: route.ifname,
        metric: route.metric
      };

      return Service.successResponse(result, 201);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Modify static route
   *
   * id String Numeric ID of the Device
   * route String Numeric ID of the Route to modify
   * staticRouteRequest StaticRouteRequest  (optional)
   * returns StaticRoute
   **/
  static async devicesIdStaticroutesRoutePATCH (request, { user, server }, response) {
    const { id, org, staticRouteRequest } = request;
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const deviceObject = await devices.find({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!deviceObject || deviceObject.length === 0) {
        return Service.rejectResponse('Device not found', 404);
      }
      if (!deviceObject[0].isApproved && !staticRouteRequest.isApproved) {
        return Service.rejectResponse('Device must be first approved', 400);
      }

      const device = deviceObject[0];
      const copy = Object.assign({}, staticRouteRequest);
      copy.org = orgList[0];
      copy.method = 'staticroutes';
      copy.action = staticRouteRequest.status === 'add-failed' ? 'add' : 'del';
      const { ids } = await dispatcher.apply(device, copy.method, user, copy);
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      return Service.successResponse({ deviceId: device.id });
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Get device statistics from the database
   * @param {string} id      - device ID in mongodb, if not specified, get all devices stats
   * @param {string} ifNum   - device interface bus address
   *                           if not specified, get all device stats
   * @param {string} org     - organization ID in mongodb
   * @param {Date} startTime - start time to get stats, if not specified get all previous time
   * @param {Date} endTime   - end time to get stats, if not specified get to latest time
   * @return {Array} - Objects with device stats
   */
  static async queryDeviceStats ({ id, ifNum, org, startTime, endTime }) {
    const match = { org: new mongoose.Types.ObjectId(org) };

    if (id) match.device = new mongoose.Types.ObjectId(id);
    if (startTime && endTime) {
      match.$and = [{ time: { $gte: +startTime } }, { time: { $lte: +endTime } }];
    } else if (startTime) match.time = { $gte: +startTime };
    else if (endTime) match.time = { $lte: +endTime };

    const pipeline = [
      { $match: match },
      { $project: { time: 1, stats: { $objectToArray: '$stats' } } },
      { $unwind: '$stats' },
      ...(ifNum ? [{ $match: { 'stats.k': ifNum.replaceAll('.', ':') } }] : []),
      {
        $group:
              {
                _id: { time: '$time', interface: (ifNum) || 'All' },
                rx_bps: { $sum: '$stats.v.rx_bps' },
                tx_bps: { $sum: '$stats.v.tx_bps' },
                rx_pps: { $sum: '$stats.v.rx_pps' },
                tx_pps: { $sum: '$stats.v.tx_pps' }
              }
      },
      {
        $project: {
          _id: 0,
          time: '$_id.time',
          interface: '$_id.interface',
          rx_bps: '$rx_bps',
          tx_bps: '$tx_bps',
          rx_pps: '$rx_pps',
          tx_pps: '$tx_pps'
        }
      },
      { $sort: { time: -1 } }
    ];

    const stats = await deviceStats.aggregate(pipeline).allowDiskUse(true);
    return stats;
  }

  /**
   * Get tunnel statistics from the database
   * @param {string} id          - device ID in mongodb, if not specified, get all stats
   * @param {string} tunnelnum   - tunnel number (usually a devId address)
   *                               if not specified, get all tunnels stats
   * @param {string} org         - organization ID in mongodb
   * @param {Date} startTime     - start time to get stats, if not specified get all previous time
   * @param {Date} endTime       - end time to get stats, if not specified get to latest time
   * @return {Array} - Objects with tunnel stats
   */
  static async queryDeviceTunnelStats ({ id, tunnelnum, org, startTime, endTime }) {
    const match = { org: new mongoose.Types.ObjectId(org) };

    if (id) match.device = new mongoose.Types.ObjectId(id);
    if (startTime && endTime) {
      match.$and = [{ time: { $gte: +startTime } }, { time: { $lte: +endTime } }];
    } else if (startTime) match.time = { $gte: +startTime };
    else if (endTime) match.time = { $lte: +endTime };

    const pipeline = [
      { $match: match },
      { $project: { time: 1, tunnels: { $objectToArray: '$tunnels' } } },
      { $unwind: '$tunnels' },
      ...(tunnelnum ? [{ $match: { 'tunnels.k': tunnelnum } }] : []),
      {
        $group:
              {
                _id: { time: '$time', tunnel: (tunnelnum) || 'All' },
                rx_bps: { $sum: '$tunnels.v.rx_bps' },
                tx_bps: { $sum: '$tunnels.v.tx_bps' },
                rx_pps: { $sum: '$tunnels.v.rx_pps' },
                tx_pps: { $sum: '$tunnels.v.tx_pps' },
                drop_rate: { $max: '$tunnels.v.drop_rate' },
                rtt: { $max: '$tunnels.v.rtt' },
                status: { $min: '$tunnels.v.status' }
              }
      },
      {
        $project: {
          _id: 0,
          time: '$_id.time',
          interface: '$_id.tunnel',
          rx_bps: '$rx_bps',
          tx_bps: '$tx_bps',
          rx_pps: '$rx_pps',
          tx_pps: '$tx_pps',
          drop_rate: '$drop_rate',
          rtt: '$rtt',
          status: '$status'
        }
      },
      { $sort: { time: -1 } }
    ];

    const stats = await deviceStats.aggregate(pipeline).allowDiskUse(true);
    return stats;
  }

  /**
   * Get device health from the database
   * @param {string} id      - device ID in mongodb, if not specified, get all devices stats
   * @param {string} org     - organization ID in mongodb
   * @param {Date} startTime - start time to get stats, if not specified get all previous time
   * @param {Date} endTime   - end time to get stats, if not specified get to latest time
   * @return {Array} - Objects with device stats
   */
  static async queryDeviceHealth ({ id, org, startTime, endTime }) {
    const match = { org: new mongoose.Types.ObjectId(org) };
    if (id) match.device = new mongoose.Types.ObjectId(id);
    if (startTime && endTime) {
      match.$and = [{ time: { $gte: +startTime } }, { time: { $lte: +endTime } }];
    } else if (startTime) match.time = { $gte: +startTime };
    else if (endTime) match.time = { $lte: +endTime };

    const pipeline = [
      { $match: match },
      {
        $project: {
          _id: 0,
          time: 1,
          cpu: '$health.cpu',
          disk: '$health.disk',
          mem: '$health.mem',
          temp: '$health.temp'
        }
      },
      { $sort: { time: -1 } }
    ];

    const stats = await deviceStats.aggregate(pipeline).allowDiskUse(true);
    return stats;
  }

  /**
   * Retrieve devices statistics information
   *
   * id Object Numeric ID of the Device to fetch information about
   * returns DeviceStatistics
   **/
  static async devicesStatisticsGET ({ org, startTime, endTime }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const stats = await DevicesService.queryDeviceStats({
        org: orgList[0].toString(),
        ifNum: null, // null to get all interfaces stats
        id: null, // null get all devices stats
        startTime: startTime,
        endTime: endTime
      });
      return Service.successResponse(stats);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device statistics information
   *
   * id Object Numeric ID of the Device to fetch information about
   * returns DeviceStatistics
   **/
  static async devicesIdStatisticsGET ({ id, org, ifnum, startTime, endTime }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const stats = await DevicesService.queryDeviceStats({
        org: orgList[0].toString(),
        id: id,
        ifNum: ifnum,
        startTime: startTime,
        endTime: endTime
      });
      return Service.successResponse(stats);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device tunnels
   *
   * id Object Numeric ID of the Device to fetch information about
   * returns List
   **/
  static async devicesIdTunnelsGET ({ id, org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);

      const tunnels = await tunnelsModel.find({
        isActive: true,
        org: { $in: orgList },
        $or: [{ deviceA: id }, { deviceB: id }]
      }).populate('deviceA', 'name interfaces machineId')
        .populate('deviceB', 'name interfaces machineId')
        .populate('pathlabel')
        .populate('peer')
        .populate('org', 'tunnelRange')
        .lean();

      const tunnelMap = tunnels.map((d) => {
        return TunnelsService.selectTunnelParams(d);
      });

      return Service.successResponse(tunnelMap);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device tunnel statistics information
   *
   * id Object Numeric ID of the Device to fetch information about
   * returns DeviceTunnelStatistics
   **/
  static async devicesIdTunnelStatisticsGET ({ id, org, tunnelnum, startTime, endTime }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const stats = await DevicesService.queryDeviceTunnelStats({
        org: orgList[0].toString(),
        id: id,
        tunnelnum: tunnelnum,
        startTime: startTime,
        endTime: endTime
      });
      return Service.successResponse(stats);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device health information
   *
   * id Object Numeric ID of the Device to fetch information about
   * returns DeviceHealth
   **/
  static async devicesIdHealthGET ({ id, org, startTime, endTime }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const stats = await DevicesService.queryDeviceHealth({
        org: orgList[0].toString(),
        id: id,
        startTime: startTime,
        endTime: endTime
      });
      return Service.successResponse(stats);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Delete DHCP
   *
   * id String Numeric ID of the Device
   * dhcpId String Numeric ID of the DHCP to delete
   * org String Organization to be filtered by (optional)
   * no response value expected for this operation
   **/
  static async devicesIdDhcpDhcpIdDELETE ({ id, dhcpId, force, org }, { user, server }, response) {
    try {
      const isForce = (force === 'yes');
      const orgList = await getAccessTokenOrgList(user, org, true);
      const device = await devices.findOneAndUpdate(
        {
          _id: new mongoose.Types.ObjectId(id),
          org: { $in: orgList }
        },
        { $set: { 'dhcp.$[elem].status': 'del-wait' } },
        {
          arrayFilters: [{ 'elem._id': new mongoose.Types.ObjectId(dhcpId) }],
          new: false
        }
      );

      if (!device) return Service.rejectResponse('Device not found', 404);
      const deleteDhcp = device.dhcp.filter((s) => {
        return (s.id === dhcpId);
      });

      if (deleteDhcp.length !== 1) return Service.rejectResponse('DHCP ID not found', 404);

      const deleteDhcpObj = deleteDhcp[0].toObject();

      // If previous status was del-wait, no need to resend the job
      if (deleteDhcpObj.status !== 'del-wait') {
        const copy = Object.assign({}, deleteDhcpObj);
        copy.org = orgList[0];
        copy.method = 'dhcp';
        copy._id = dhcpId;
        copy.action = 'del';
        const { ids } = await dispatcher.apply(device, copy.method, user, copy);
        DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      }

      // If force delete specified, delete the entry regardless of the job status
      if (isForce) {
        await devices.findOneAndUpdate(
          { _id: device._id },
          {
            $pull: {
              dhcp: {
                _id: new mongoose.Types.ObjectId(dhcpId)
              }
            }
          }
        );
      }

      return Service.successResponse(null, 202);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Get DHCP by ID
   *
   * id String Numeric ID of the Device
   * dhcpId String Numeric ID of the DHCP to get
   * org String Organization to be filtered by (optional)
   * returns Dhcp
   **/
  static async devicesIdDhcpDhcpIdGET ({ id, dhcpId, org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const device = await devices.findOne(
        {
          _id: new mongoose.Types.ObjectId(id),
          org: { $in: orgList }
        }
      );

      if (!device) return Service.rejectResponse('Device not found', 404);

      if (!device.dhcp || !Array.isArray(device.dhcp)) {
        return Service.rejectResponse('DHCP not found', 404);
      }

      const resultDhcp = device.dhcp.filter((s) => {
        return (s.id === dhcpId);
      });
      if (resultDhcp.length !== 1) return Service.rejectResponse('DHCP ID not found', 404);

      const result = {
        _id: resultDhcp[0].id,
        interface: resultDhcp[0].interface,
        rangeStart: resultDhcp[0].rangeStart,
        rangeEnd: resultDhcp[0].rangeEnd,
        dns: resultDhcp[0].dns,
        macAssign: resultDhcp[0].macAssign,
        status: resultDhcp[0].status
      };

      return Service.successResponse(result, 200);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Modify DHCP
   *
   * id String Numeric ID of the Device
   * dhcpId String Numeric ID of the DHCP to modify
   * org String Organization to be filtered by (optional)
   * dhcpRequest DhcpRequest  (optional)
   * returns Dhcp
   **/
  static async devicesIdDhcpDhcpIdPUT ({ id, dhcpId, org, ...dhcpRequest }, { user, server }, res) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const deviceObject = await devices.findOne({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!deviceObject) {
        return Service.rejectResponse('Device not found', 404);
      }
      if (!deviceObject.isApproved) {
        throw new Error('Device must be first approved');
      }

      if (!deviceObject.dhcp || !Array.isArray(deviceObject.dhcp)) {
        return Service.rejectResponse('DHCP not found', 404);
      }

      // Currently we allow only one change at a time to the device
      if (deviceObject.dhcp.some(d => d.status.includes('wait'))) {
        throw new Error('Only one device change is allowed at any time');
      }
      const dhcpFiltered = deviceObject.dhcp.filter((s) => {
        return (s.id === dhcpId);
      });
      if (dhcpFiltered.length !== 1) return Service.rejectResponse('DHCP ID not found', 404);

      DevicesService.validateDhcpRequest(deviceObject, dhcpRequest);

      // Verify there is no DHCP interfaces duplication
      const hasDuplicates = deviceObject.dhcp.some(s =>
        s.id !== dhcpId && s.interface === dhcpRequest.interface
      );
      if (hasDuplicates) throw new Error('Multiple DHCP for the same interface not allowed');

      const dhcpData = {
        _id: dhcpId,
        interface: dhcpRequest.interface,
        rangeStart: dhcpRequest.rangeStart,
        rangeEnd: dhcpRequest.rangeEnd,
        dns: dhcpRequest.dns,
        macAssign: dhcpRequest.macAssign
      };

      const updDevice = await devices.findOneAndUpdate(
        { _id: deviceObject._id },
        { $set: { 'dhcp.$[elem]': dhcpData } },
        { arrayFilters: [{ 'elem._id': new mongoose.Types.ObjectId(dhcpId) }], new: true }
      );

      const { ids } = await dispatcher.apply([deviceObject], 'modify', user, {
        org: orgList[0],
        newDevice: updDevice
      });
      DevicesService.setLocationHeader(server, res, ids, orgList[0]);
      return Service.successResponse(dhcpData, 202);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * ReApply DHCP
   *
   * id String Numeric ID of the Device
   * dhcpId String Numeric ID of the DHCP to modify
   * org String Organization to be filtered by (optional)
   * dhcpRequest DhcpRequest  (optional)
   * returns Dhcp
   **/
  static async devicesIdDhcpDhcpIdPATCH ({ id, dhcpId, org }, { user, server }, response) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const deviceObject = await devices.findOne({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!deviceObject) {
        return Service.rejectResponse('Device not found', 404);
      }
      if (!deviceObject.isApproved) {
        throw new Error('Device must be first approved');
      }

      if (!deviceObject.dhcp || !Array.isArray(deviceObject.dhcp)) {
        return Service.rejectResponse('DHCP not found', 404);
      }

      // Currently we allow only one change at a time to the device
      if (deviceObject.dhcp.some(d => d.status.includes('wait'))) {
        throw new Error('Only one device change is allowed at any time');
      }
      const dhcpFiltered = deviceObject.dhcp.filter((s) => {
        return (s.id === dhcpId);
      });
      if (dhcpFiltered.length !== 1) return Service.rejectResponse('DHCP ID not found', 404);
      const dhcpObject = dhcpFiltered[0].toObject();

      // allow to patch only in the case of failed
      if (dhcpObject.status !== 'add-failed' && dhcpObject.status !== 'remove-failed') {
        throw new Error('Only allowed for add or removed failed jobs');
      }

      const copy = Object.assign({}, dhcpObject);
      copy.org = orgList[0];
      copy.method = 'dhcp';
      copy.action = dhcpObject.status === 'add-failed' ? 'add' : 'del';
      const { ids } = await dispatcher.apply(deviceObject, copy.method, user, copy);
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      const dhcpData = {
        _id: dhcpObject.id,
        interface: dhcpObject.interface,
        rangeStart: dhcpObject.rangeStart,
        rangeEnd: dhcpObject.rangeEnd,
        dns: dhcpObject.dns,
        macAssign: dhcpObject.macAssign,
        status: dhcpObject.status
      };

      return Service.successResponse(dhcpData, 202);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Retrieve device DHCP information
   *
   * id String Numeric ID of the Device to fetch information about
   * offset Integer The number of items to skip before starting to collect the result set (optional)
   * limit Integer The numbers of items to return (optional)
   * org String Organization to be filtered by (optional)
   * returns List
   **/
  static async devicesIdDhcpGET ({ id, offset, limit, org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.findOne(
        {
          _id: new mongoose.Types.ObjectId(id),
          org: { $in: orgList }
        }
      );

      if (!device) return Service.rejectResponse('Device not found', 404);
      let result = [];
      const start = offset || 0;
      const size = limit || device.dhcp.length;
      if (device.dhcp && device.dhcp.length > 0 && start < device.dhcp.length) {
        const end = Math.min(start + size, device.dhcp.length);
        result = device.dhcp.slice(start, end);
      }

      const mappedResult = result.map(r => {
        return {
          _id: r.id,
          interface: r.interface,
          rangeStart: r.rangeStart,
          rangeEnd: r.rangeEnd,
          dns: r.dns,
          macAssign: r.macAssign,
          status: r.status
        };
      });

      return Service.successResponse(mappedResult, 200);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  static dhcpValidationSchema (dhcpRequest) {
    const _ipListValidation = (option) => {
      return Joi.string().required().custom((val, helpers) => {
        const gateways = val.split(/\s*,\s*/);
        const ipSchema = Joi.string().ip({ version: ['ipv4'], cidr: 'forbidden' });

        const valid = gateways.every(d => {
          const res = ipSchema.validate(d);
          return res.error === undefined;
        });

        if (valid) {
          return val;
        } else {
          return helpers.message(
            `the value "${val}" is not a valid DHCP option for "${option}"`);
        }
      });
    };

    const _domainName = (option) => {
      return Joi.string().required().custom((val, helpers) => {
        const valid = validateFQDN(val, false);
        if (!valid) {
          return helpers.message(`Invalid value for DHCP option "${option}"`);
        };
      });
    };

    const _number = (min = Number.MIN_VALUE, max = Number.MAX_VALUE, option = '') => {
      return Joi.number().integer().required().min(min).max(max).error(errors => {
        errors.forEach(err => {
          switch (err.code) {
            case 'number.base':
              err.message = `Value for DHCP Option "${option}" must be a number`;
              break;
            case 'number.min':
              err.message = `Value for DHCP Option "${option}"  \
              have to be greater than ${err.local.limit}`;
              break;
            case 'number.max':
              err.message = `Value for DHCP Option "${option}"  \
              have to be smaller than ${err.local.limit}`;
              break;
            default:
              break;
          }
        });
        return errors;
      });
    };

    const option = Joi.object({
      _id: Joi.string().optional(),
      option: Joi.string().required().valid(
        'routers', 'tftp-server-name', 'ntp-servers',
        'interface-mtu', 'time-offset', 'domain-name'),
      code: Joi.string().valid('3', '66', '42', '26', '2', '15').required(),
      value: Joi.when('option', {
        switch: [
          { is: 'routers', then: _ipListValidation('routers') },
          { is: 'domain-name', then: _domainName('domain-name') },
          { is: 'tftp-server-name', then: Joi.string().required() },
          { is: 'ntp-servers', then: _ipListValidation('ntp-servers') },
          { is: 'interface-mtu', then: _number(500, 9999, 'interface-mtu') },
          { is: 'time-offset', then: _number(-2147483648, 2147483647, 'interface-mtu') } // int32
        ]
      })
    });

    const schema = Joi.array().items(option);
    return schema.validate(dhcpRequest.options);
  }

  /**
   * Validate that the dhcp request
   * @param {Object} device - the device object
   * @param {Object} dhcpRequest - request values
   * @throw error, if not valid
   */
  static validateDhcpRequest (device, dhcpRequest) {
    if (!dhcpRequest.interface || dhcpRequest.interface === '') {
      throw new Error('Interface is required to define DHCP Server');
    };
    const interfaceObj = device.interfaces.find(i => {
      return i.devId === dhcpRequest.interface;
    });
    if (!interfaceObj) {
      throw new Error(`Unknown interface: ${dhcpRequest.interface} in DHCP Server parameters`);
    }
    if (!interfaceObj.isAssigned) {
      throw new Error(
        `DHCP Server can be defined only for assigned interfaces (${interfaceObj.name})`);
    }
    if (interfaceObj.type !== 'LAN') {
      throw new Error('DHCP Server can be defined only for LAN interfaces');
    }
    if (interfaceObj.IPv4 === '') {
      // eslint-disable-next-line max-len
      throw new Error(`DHCP Server cannot be defined for interface ${interfaceObj.name} without IP`);
    }

    // check that DHCP Range Start/End IP are on the same subnet with interface IP
    if (!cidr.overlap(`${interfaceObj.IPv4}/${interfaceObj.IPv4Mask}`,
    `${dhcpRequest.rangeStart}/32`)) {
      // eslint-disable-next-line max-len
      throw new Error('DHCP Server Range Start IP address is not on the same subnet with interface IP');
    }
    if (!cidr.overlap(`${interfaceObj.IPv4}/${interfaceObj.IPv4Mask}`,
    `${dhcpRequest.rangeEnd}/32`)) {
      // eslint-disable-next-line max-len
      throw new Error('DHCP Server Range End IP address is not on the same subnet with interface IP');
    }

    const [start, end] = getStartEndIp(interfaceObj.IPv4, interfaceObj.IPv4Mask);
    if (dhcpRequest.rangeStart === start || dhcpRequest.rangeStart === end) {
      // eslint-disable-next-line max-len
      throw new Error('DHCP Server Range Start IP address cannot be Network or Broadcast IP');
    }

    if (dhcpRequest.rangeEnd === start || dhcpRequest.rangeEnd === end) {
      // eslint-disable-next-line max-len
      throw new Error('DHCP Server Range End IP address cannot be Network or Broadcast IP');
    }

    // check that DHCP range End address IP is greater than Start IP address
    const ip2int = IP => IP.split('.')
      .reduce((res, val, idx) => res + (+val) * 256 ** (3 - idx), 0);
    if (ip2int(dhcpRequest.rangeStart) > ip2int(dhcpRequest.rangeEnd)) {
      throw new Error('DHCP Server Range End IP address must be greater than Start IP address');
    }
    // Check that no repeated mac, host or IP
    const macLen = dhcpRequest.macAssign.length;
    const uniqMacs = uniqBy(dhcpRequest.macAssign, 'mac');
    const uniqHosts = uniqBy(dhcpRequest.macAssign, 'host');
    const uniqIPs = uniqBy(dhcpRequest.macAssign, 'ipv4');
    if (uniqMacs.length !== macLen) {
      throw new Error('DHCP Server MAC bindings MACs are not unique');
    }
    if (uniqHosts.length !== macLen) {
      throw new Error('DHCP Server MAC bindings hosts are not unique');
    }
    if (uniqIPs.length !== macLen) {
      throw new Error('DHCP Server MAC bindings IPs are not unique');
    }

    // validate DHCP options values.
    const result = this.dhcpValidationSchema(dhcpRequest);
    if (result.error) {
      throw new Error(`${result.error.details[0].message}`);
    }
  }

  /**
   * Add DHCP server
   *
   * id String Numeric ID of the Device
   * org String Organization to be filtered by (optional)
   * dhcpRequest DhcpRequest  (optional)
   * returns Dhcp
   **/
  static async devicesIdDhcpPOST ({ id, org, ...dhcpRequest }, { user, server }, response) {
    let session;
    try {
      session = await mongoConns.getMainDB().startSession();
      await session.startTransaction();
      const orgList = await getAccessTokenOrgList(user, org, true);
      const deviceObject = await devices.findOne({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      }).session(session);
      if (!deviceObject) {
        return Service.rejectResponse('Device not found', 404);
      }
      if (!deviceObject.isApproved) {
        throw new Error('Device must be first approved');
      }

      if (!deviceObject.dhcp || !Array.isArray(deviceObject.dhcp)) {
        return Service.rejectResponse('DHCP not found', 404);
      }

      if (!deviceObject.interfaces || !Array.isArray(deviceObject.interfaces)) {
        return Service.rejectResponse('Device interfaces not found', 404);
      }

      DevicesService.validateDhcpRequest(deviceObject, dhcpRequest);

      // Verify that no dhcp has been defined for the interface
      const dhcpObject = deviceObject.dhcp.filter((s) => {
        return (s.interface === dhcpRequest.interface);
      });
      if (dhcpObject.length > 0) throw new Error('DHCP already configured for that interface');

      // for bridge feature we allow to set only one dhcp config
      // for one of the interface in the bridge
      const interfaceObj = deviceObject.interfaces.find(i => i.devId === dhcpRequest.interface);
      const addr = interfaceObj.IPv4;
      const bridgedInterfacesIds = deviceObject.interfaces.filter(i => {
        return i.devId !== dhcpRequest.interface && i.isAssigned && i.IPv4 === addr;
      }).map(i => i.devId);

      if (bridgedInterfacesIds.length) {
        const dhcp = deviceObject.dhcp.map(d => d.interface);
        const dhcpConfigured = bridgedInterfacesIds.some(i => dhcp.includes(i));
        if (dhcpConfigured) {
          throw new Error(`DHCP already configured for an interface in ${addr} bridge`);
        }
      }

      const dhcpData = {
        interface: dhcpRequest.interface,
        rangeStart: dhcpRequest.rangeStart,
        rangeEnd: dhcpRequest.rangeEnd,
        dns: dhcpRequest.dns,
        macAssign: dhcpRequest.macAssign,
        status: 'add-wait'
      };

      // eslint-disable-next-line new-cap
      const dhcp = new dhcpModel(dhcpData);
      dhcp.$session(session);

      await devices.findOneAndUpdate(
        { _id: deviceObject._id },
        {
          $push: {
            dhcp: dhcp
          }
        },
        { new: true }
      ).session(session);

      await session.commitTransaction();
      session = null;

      const copy = Object.assign({}, dhcpRequest);
      copy.method = 'dhcp';
      copy._id = dhcp.id;
      copy.action = 'add';
      copy.org = orgList[0];
      const { ids } = await dispatcher.apply(deviceObject, copy.method, user, copy);
      const result = { ...dhcpData, _id: dhcp._id.toString() };
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      return Service.successResponse(result, 202);
    } catch (e) {
      if (session) session.abortTransaction();
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  static async devicesIdInterfacesIdActionPOST ({
    org, id, interfaceId, ...interfaceOperationReq
  }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false, null, '', true);

      const deviceObject = await devices.findOne({
        _id: id,
        org: { $in: orgList },
        'interfaces._id': interfaceId
      }).lean();

      if (!deviceObject) {
        return Service.rejectResponse('Device or Interface not found', 404);
      };

      const selectedIf = deviceObject.interfaces.find(i => i._id.toString() === interfaceId);
      const { valid, err } = validateOperations(selectedIf, interfaceOperationReq);

      if (!valid) {
        logger.warn('interface perform operation failed',
          {
            params: { body: interfaceOperationReq, err: err }
          });
        return Service.rejectResponse(err, 500);
      }

      const interfaceType = selectedIf.deviceType;

      const actions = {
        lte: {
          reset: {
            job: true,
            message: 'reset-lte',
            title: 'Reset LTE modem'
          },
          pin: {
            job: false,
            message: 'modify-lte-pin',
            onError: async (jobId, agentError, parsedError) => {
              try {
                const regex = new RegExp(/(?<='data': {).+?(?=})/g);
                let data = agentError.match(regex);
                if (data) {
                  data = data[0].replace(/'/g, '"');
                }

                data = JSON.parse(`{${data}}`);
                data = mapLteNames(data);
                await updatePin(data, deviceObject, interfaceId, selectedIf);
                return JSON.stringify({ err_msg: parsedError, data: data });
              } catch (err) { }
            },
            onComplete: async (jobId, response) => {
              if (response.message && response.message.data) {
                const data = mapLteNames(response.message.data);
                response.message.data = data;
                await updatePin(data, deviceObject, interfaceId, selectedIf);
                return data;
              }
            }
          }
        }
      };

      const agentAction = actions[interfaceType]
        ? actions[interfaceType][interfaceOperationReq.op]
          ? actions[interfaceType][interfaceOperationReq.op]
          : null
        : null;

      if (agentAction) {
        const params = interfaceOperationReq.params || {};
        params.dev_id = selectedIf.devId;

        if (agentAction.validate) {
          const { valid, err } = agentAction.validate();

          if (!valid) {
            logger.warn('interface perform operation failed',
              {
                params: { body: interfaceOperationReq, err: err }
              });
            return Service.rejectResponse(err, 500);
          }
        }

        if (agentAction.job) {
          const tasks = [{ entity: 'agent', message: agentAction.message, params: params }];
          const callback = agentAction.onComplete ? agentAction.onComplete : null;
          try {
            const job = await deviceQueues
              .addJob(
                deviceObject.machineId,
                user.username,
                orgList[0],
                // Data
                {
                  title: agentAction.title,
                  tasks: tasks
                },
                // Response data
                {
                  method: agentAction.message,
                  data: {
                    device: deviceObject._id,
                    org: orgList[0],
                    shouldUpdateTunnel: false
                  }
                },
                // Metadata
                { priority: 'normal', attempts: 1, removeOnComplete: false },
                // Complete callback
                callback
              );
            logger.info('Interface action job queued', { params: { job } });
          } catch (err) {
            logger.error('Interface action job failed', {
              params: { machineId: deviceObject.machineId, error: err.message }
            });
            return Service.rejectResponse(err.message, 500);
          }
        } else {
          const isConnected = connections.isConnected(deviceObject.machineId);
          if (!isConnected) {
            return Service.successResponse({
              error: null,
              deviceStatus: 'disconnected'
            });
          }

          let response = {};
          try {
            response = await connections.deviceSendMessage(
              null,
              deviceObject.machineId,
              {
                entity: 'agent',
                message: agentAction.message,
                params: params
              },
              configs.get('directMessageTimeout', 'number')
            );
          } catch (e) {
            return DevicesService.handleRequestError(e, { deviceStatus: 'connected' });
          }

          if (!response.ok) {
            logger.error('Failed to perform interface operation', {
              params: {
                deviceId: id, response: response.message
              }
            });

            // The error message is *a string* that looks as follows:
            // 'modify-lte-pin({'enable': True, ....'}): {'err_msg': '...', 'data': {....}}'
            // Here, prase it and get the 'err_mgs' and the 'data' if exists.
            let error = null;

            let fullErrMsg = null;
            if (Array.isArray(response?.message?.errors) && response.message.errors?.[0]) {
              // from agent version 6, the error message contains 'errors' list.
              fullErrMsg = response.message.errors[0];
            } else {
              fullErrMsg = response.message;
            }

            const regex = new RegExp(/(?<='err_msg': ').+?(?=')/g);
            const errMsg = fullErrMsg.match(regex);
            if (errMsg) {
              error = errMsg[0];
            }

            if (agentAction.onError) {
              error = await agentAction.onError(null, fullErrMsg, error);
            }

            return Service.rejectResponse(error, 500);
          }

          if (agentAction.onComplete) {
            await agentAction.onComplete(null, response);
          }

          return Service.successResponse({
            message: response.message,
            deviceStatus: 'connected',
            error: null
          }, 200);
        }
      }

      return Service.successResponse({ deviceStatus: 'connected', error: null }, 200);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Invalid input',
        e.status || 500
      );
    }
  };

  /**
   * Get Device Status Information
   *
   * id String Numeric ID of the Device to retrieve configuration
   * org String Organization to be filtered by (optional)
   * returns DeviceStatus
   **/
  static async devicesIdStatusGET ({ id, org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.findOne(
        { _id: id, org: { $in: orgList } },
        'sync machineId isApproved interfaces.devId interfaces.internetAccess interfaces.linkStatus'
      ).lean();
      if (!device) {
        return Service.rejectResponse('Device not found', 404);
      }
      const { sync, machineId, isApproved, interfaces } = device;
      const isConnected = connections.isConnected(machineId);

      const status = deviceStatus.getDeviceStatus(machineId) || {};
      const lteStatus = status.lteStatus;
      const wifiStatus = status.wifiStatus;

      return Service.successResponse({
        sync,
        isApproved,
        connection: `${isConnected ? '' : 'dis'}connected`,
        interfaces,
        lteStatus,
        wifiStatus
      });
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Invalid input',
        e.status || 500
      );
    }
  }

  /**
   * Send Linux Command to Device
   *
   * id String Numeric ID of the Device
   * org String Organization to be filtered by
   * sendRequest Send Command Request
   * returns Command Output Result
   **/
  static async devicesIdSendPOST ({ id, org, ...deviceSendRequest }, { user }, response) {
    try {
      if (!deviceSendRequest.api || !deviceSendRequest.entity) {
        throw new Error('Request must include entity and api fields');
      }
      const orgList = await getAccessTokenOrgList(user, org, false, null, '', true);
      const deviceObject = await devices.findOne({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!deviceObject) {
        return Service.rejectResponse('Device not found', 404);
      }
      if (!deviceObject.isApproved) {
        throw new Error('Device must be first approved');
      }
      if (!connections.isConnected(deviceObject.machineId)) {
        return Service.successResponse({
          error: null,
          deviceStatus: 'disconnected'
        });
      }

      const request = {
        entity: deviceSendRequest.entity,
        message: deviceSendRequest.api
      };
      if (deviceSendRequest.params) {
        request.params = deviceSendRequest.params;
      }

      const result = await connections.deviceSendMessage(
        null,
        deviceObject.machineId,
        request,
        100000 // 100 sec
      );

      return Service.successResponse({ ...result, error: null }, 200);
    } catch (e) {
      return DevicesService.handleRequestError(e, { deviceStatus: 'connected' });
    }
  }

  /**
   * Get OSPF configuration
   *
   * id String Numeric ID of the Device
   * org String Organization to be filtered by (optional)
   * returns OSPF configuration
   **/
  static async devicesIdRoutingOSPFGET ({ id, org }, { user }) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, false);
      const device = await devices.findOne(
        {
          _id: new mongoose.Types.ObjectId(id),
          org: { $in: orgList }
        }
      );

      if (!device) return Service.rejectResponse('Device not found', 404);

      return Service.successResponse(sanitizeDeviceOspf(device.ospf), 200);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Modify OSPF configuration
   *
   * id String Numeric ID of the Device
   * org String Organization to be filtered by
   * ospfConfigs ospfConfigs
   * returns OSPF configuration
   **/
  static async devicesIdRoutingOSPFPUT ({ id, org, ...ospfConfigs }, { user, server }, response) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);
      const deviceObject = await devices.findOne({
        _id: new mongoose.Types.ObjectId(id),
        org: { $in: orgList }
      });
      if (!deviceObject) {
        return Service.rejectResponse('Device not found', 404);
      }
      if (!deviceObject.isApproved) {
        throw new Error('Device must be first approved');
      }

      const origOspf = plainSubdoc(deviceObject.ospf);
      const { keyConfigured: _ignoredKeyConfigured, ...ospfUpdate } = ospfConfigs;
      if (ospfUpdate.key === undefined) {
        delete ospfUpdate.key;
      }
      const nextOspf = {
        ...origOspf,
        ...ospfUpdate
      };

      const updDevice = await devices.findOneAndUpdate(
        { _id: deviceObject._id },
        { $set: { ospf: nextOspf } },
        { new: true, runValidators: true }
      );

      const { ids } = await dispatcher.apply([deviceObject], 'modify', user, {
        org: orgList[0],
        newDevice: updDevice
      });
      DevicesService.setLocationHeader(server, response, ids, orgList[0]);
      return Service.successResponse(sanitizeDeviceOspf(updDevice?.ospf ?? nextOspf), 202);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Modify device coordinates configuration
   *
   * id String Numeric ID of the Device
   * org String Organization to be filtered by
   * coordsConfig Coordinates Configs
   * returns coordinates configuration
   **/
  static async devicesIdCoordsPUT ({ id, org, ...coordsConfigs }, { user, server }, response) {
    try {
      const orgList = await getAccessTokenOrgList(user, org, true);

      if (!coordsConfigs.coords ||
        coordsConfigs.coords.length !== 2 ||
        coordsConfigs.coords.some((c) => typeof c !== 'number')) {
        throw new Error('Coordinates should contain an array of longitude, latitude numbers');
      }

      const updDevice = await devices.updateOne(
        { _id: new mongoose.Types.ObjectId(id), org: { $in: orgList } },
        { $set: { coords: coordsConfigs.coords } },
        { runValidators: true, upsert: false }
      );

      if (updDevice.n !== 1) { // Device not matched
        throw new Error('Device not found');
      }

      return Service.successResponse(coordsConfigs, 200);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Sets Location header of the response, used in some integrations
   * @param {Object} response - response to http request
   * @param {Array} jobsIds - array of jobs ids
   * @param {string} orgId - ID of the organization
   */
  static setLocationHeader (server, response, jobsIds, orgId) {
    if (jobsIds.length) {
      const locationHeader = `${server}/api/jobs?status=all&ids=${
        jobsIds.join('%2C')}&org=${orgId}`;
      response.setHeader('Location', locationHeader);
    }
  }

  static handleRequestError (e, payload, code = 200) {
    if (e instanceof TypedError && e.code === ErrorTypes.TIMEOUT.code) {
      return Service.successResponse({ ...payload, error: 'timeout' }, code);
    } else {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }
}

const deviceApplicationFilters = [{
  // split applications array to objects. Note! this creates duplication in devices,
  // remember to group it back
  $unwind: {
    path: '$applications',
    preserveNullAndEmptyArrays: true
  }
},
{
  $lookup: {
    from: 'applications',
    localField: 'applications.app',
    foreignField: '_id',
    as: 'applications.app'
  }
},
{
  $unwind: {
    path: '$applications.app',
    preserveNullAndEmptyArrays: true
  }
},
{
  $lookup: {
    from: 'applicationStore',
    localField: 'applications.app.appStoreApp',
    foreignField: '_id',
    as: 'applications.app.appStoreApp'
  }
},
{
  $unwind: {
    path: '$applications.app.appStoreApp',
    preserveNullAndEmptyArrays: true
  }
},
{
  $group: {
    _id: '$_id',
    device: { $first: '$$ROOT' },
    applications: {
      $push: '$applications'
    }
  }
},
{
  $addFields: {
    'device.applications': {
      $filter: {
        input: '$applications',
        as: 'app',
        cond: {
          $ne: ['$$app.app', {}]
        }
      }
    }
  }
},
{
  $replaceRoot: { newRoot: '$device' }
}];

async function updatePin (data, device, interfaceId, lteInterface) {
  // update pin in database
  await devices.updateOne(
    { _id: device.id, org: device.org, 'interfaces._id': interfaceId },
    {
      $set: {
        'interfaces.$.deviceParams.initial_pin1_state': data
      }
    }
  );

  // update pin in stats cache
  const devId = lteInterface.devId;
  const machineId = device.machineId;
  const updated = deviceStatus.getDeviceLteStatus(machineId, devId);
  updated.pinState = {
    ...updated.pinState,
    ...data
  };

  deviceStatus.setDeviceLteStatus(machineId, devId, updated);
}

/**
 * Get CPU optimization recommendations for a device
 * @param {String} id - Device ID
 * @param {Object} org - Organization ID
 * @returns {Object} CPU optimization recommendations
 */
DevicesService.devicesIdCpuOptimizationGET = async ({ id, org }, { user }) => {
  try {
    // Get organization list for user access control
    const orgList = await getAccessTokenOrgList(user, org, false);

    const device = await devices.findOne(
      { _id: new mongoose.Types.ObjectId(id), org: { $in: orgList } },
      '_id hostname cpuInfo interfaces policies versions'
    ).populate('policies.qos.policy', '_id name');

    if (!device) {
      return Service.rejectResponse('Device not found', 404);
    }

    const cpuInfo = getCpuInfo(device.cpuInfo);
    const hasQos = !!(device.policies?.qos?.policy);
    const wanInterfaces = device.interfaces.filter(
      ifc => ifc.isAssigned && ifc.type === 'WAN'
    ).length;

    // Calculate recommended cores
    const recommendedCores = calculateRecommendedVppCores(device);

    // Calculate current utilization
    const currentUtilization = cpuInfo.hwCores > 0
      ? ((cpuInfo.vppCores + 1) / cpuInfo.hwCores * 100).toFixed(1)
      : 0;

    const recommendedUtilization = cpuInfo.hwCores > 0
      ? ((recommendedCores + 1) / cpuInfo.hwCores * 100).toFixed(1)
      : 0;

    // Estimate performance improvement
    const performanceMultiplier = recommendedCores / Math.max(cpuInfo.vppCores, 1);
    const estimatedImprovementPercent = Math.round((performanceMultiplier - 1) * 100);

    // Generate optimization status
    let status = 'optimal';
    let message = 'Device CPU configuration is optimal';
    let canOptimize = false;

    if (cpuInfo.hwCores <= 2) {
      status = 'minimal';
      message = 'Device has minimal CPU configuration (2 cores). No optimization available.';
    } else if (cpuInfo.vppCores < recommendedCores) {
      status = 'underutilized';
      message = `Device is using ${cpuInfo.vppCores} vRouter core${cpuInfo.vppCores > 1 ? 's' : ''} ` +
                `but can benefit from ${recommendedCores} cores for better performance.`;
      canOptimize = true;
    } else if (cpuInfo.vppCores === recommendedCores) {
      status = 'optimal';
      message = 'Device CPU configuration is optimal for current workload';
    } else {
      status = 'over-allocated';
      message = `Device is using ${cpuInfo.vppCores} vRouter cores, ` +
                `which may be more than needed. Recommended: ${recommendedCores} cores.`;
    }

    // QoS compatibility check
    const qosCompatible = cpuInfo.vppCores >= 2 && cpuInfo.hwCores >= 3;
    const qosRecommendation = hasQos
      ? (qosCompatible ? 'QoS is supported with current configuration' : 'Increase to 2+ vRouter cores for QoS')
      : (qosCompatible ? 'Device is ready for QoS deployment' : 'QoS requires 2+ vRouter cores');

    const optimization = {
      deviceId: id,
      hostname: device.hostname,
      current: {
        hwCores: cpuInfo.hwCores,
        vppCores: cpuInfo.vppCores,
        configuredVppCores: cpuInfo.configuredVppCores,
        powerSaving: cpuInfo.powerSaving,
        utilization: `${currentUtilization}%`
      },
      recommended: {
        vppCores: recommendedCores,
        utilization: `${recommendedUtilization}%`,
        improvement: canOptimize ? `+${estimatedImprovementPercent}%` : 'N/A'
      },
      optimization: {
        status: status,
        message: message,
        canOptimize: canOptimize,
        estimatedThroughputGain: canOptimize
          ? `${performanceMultiplier.toFixed(1)}x (${estimatedImprovementPercent}% improvement)`
          : 'N/A'
      },
      workload: {
        wanInterfaces: wanInterfaces,
        hasQos: hasQos,
        qosCompatible: qosCompatible,
        qosRecommendation: qosRecommendation
      },
      recommendations: []
    };

    // Generate specific recommendations
    if (canOptimize) {
      optimization.recommendations.push({
        priority: 'high',
        action: 'increase_vpp_cores',
        description: `Increase vRouter cores from ${cpuInfo.vppCores} to ${recommendedCores}`,
        expectedBenefit: `Estimated ${estimatedImprovementPercent}% throughput improvement`,
        steps: [
          'Go to Device Settings → Hardware Configuration',
          `Set vRouter Cores to ${recommendedCores}`,
          'Apply changes (device will restart)'
        ]
      });
    }

    if (!qosCompatible && cpuInfo.hwCores >= 3) {
      optimization.recommendations.push({
        priority: 'medium',
        action: 'enable_qos_support',
        description: 'Increase cores to enable QoS traffic shaping',
        expectedBenefit: 'Enable advanced traffic management and prioritization',
        steps: [
          'Increase vRouter cores to at least 2',
          'Navigate to Policies → QoS',
          'Apply QoS policy to device'
        ]
      });
    }

    if (cpuInfo.powerSaving && cpuInfo.vppCores === 1 && cpuInfo.hwCores > 2) {
      optimization.recommendations.push({
        priority: 'low',
        action: 'disable_power_saving',
        description: 'Disable power saving to enable multi-core operation',
        expectedBenefit: 'Allow using multiple VPP cores for better performance',
        steps: [
          'Go to Device Settings → Hardware Configuration',
          'Disable Power Saving mode',
          'Increase vRouter cores as needed'
        ]
      });
    }

    return Service.successResponse(optimization);
  } catch (e) {
    return Service.rejectResponse(
      e.message || 'Internal Server Error',
      e.status || 500
    );
  }
};

/**
 * Update device hardware configuration (VPP cores and power saving)
 *
 * @param {Object} params - Request parameters
 * @param {string} params.id - Device ID
 * @param {string} params.org - Organization ID (optional)
 * @param {number} params.vRouterCores - Number of VPP cores
 * @param {boolean} params.powerSaving - Power saving mode
 * @param {Object} context - Request context
 * @param {Object} context.user - User object
 * @param {Object} context.server - Server object
 * @returns {Promise<Object>} Response with job information
 */
DevicesService.devicesIdHardwarePUT = async ({ id, org, vRouterCores, powerSaving }, { user, server }, response) => {
  try {
    // Validate input
    if (!vRouterCores || vRouterCores < 1) {
      return Service.rejectResponse('vRouterCores must be at least 1', 400);
    }

    // Get organization list for access control
    const orgList = await getAccessTokenOrgList(user, org, true);

    // Find the device using find() to get an array (required by dispatcher)
    const opDevice = await devices.find({
      _id: new mongoose.Types.ObjectId(id),
      org: { $in: orgList }
    });

    if (opDevice.length !== 1) {
      return Service.rejectResponse('Device not found', 404);
    }

    const device = opDevice[0];

    // Check if device is approved
    if (!device.isApproved) {
      return Service.rejectResponse('Device must be approved before modifying hardware configuration', 400);
    }

    // Validate vRouterCores against hardware limits
    const hwCores = device.cpuInfo?.hwCores || 2;
    if (vRouterCores >= hwCores) {
      return Service.rejectResponse(
        `vRouterCores (${vRouterCores}) must be less than hardware cores (${hwCores}). ` +
        'At least 1 core must be reserved for the system.',
        400
      );
    }

    // Check if change is needed
    // Use vppCores (actual device state) for comparison, not configuredVppCores
    // This ensures we retry if the device failed to apply previous configuration
    const currentVppCores = device.cpuInfo?.vppCores || 1;
    const currentPowerSaving = device.cpuInfo?.powerSaving || false;
    const configuredVppCores = device.cpuInfo?.configuredVppCores || currentVppCores;

    logger.info('Hardware configuration check', {
      deviceId: id,
      currentVppCores,
      configuredVppCores,
      currentPowerSaving,
      requestedVppCores: vRouterCores,
      requestedPowerSaving: powerSaving,
      cpuInfo: device.cpuInfo
    });

    // Skip if both actual state and target config match the request
    if (currentVppCores === vRouterCores &&
        configuredVppCores === vRouterCores &&
        currentPowerSaving === powerSaving) {
      return Service.successResponse({
        message: 'Hardware configuration is already set to these values and device is synchronized',
        changed: false
      });
    }

    // Update the device configuration in database
    device.cpuInfo = device.cpuInfo || {};
    device.cpuInfo.configuredVppCores = vRouterCores;

    if (powerSaving !== undefined) {
      device.cpuInfo.powerSaving = powerSaving;
    }

    await device.save();

    logger.info('Applying hardware configuration through dispatcher', {
      deviceId: id,
      vRouterCores,
      powerSaving
    });

    // Apply the configuration through dispatcher using modifyHardware method
    // The modifyHardware expects meta.cpuInfo with configuredVppCores
    const {
      ids, status, message, errorCodes = []
    } = await dispatcher.apply(opDevice, 'modifyHardware',
      user, {
        org: orgList[0],
        meta: {
          cpuInfo: {
            configuredVppCores: vRouterCores,
            powerSaving: powerSaving !== undefined ? powerSaving : currentPowerSaving
          }
        }
      });

    logger.info('Dispatcher apply result', {
      ids,
      status,
      message,
      errorCodes
    });

    // Set location header for created jobs
    DevicesService.setLocationHeader(server, response, ids, orgList[0]);

    return Service.successResponse({
      message: 'Hardware configuration update initiated successfully',
      jobId: ids && ids.length > 0 ? ids[0] : null,
      status: status,
      details: message,
      errorCodes: errorCodes,
      configuration: {
        vRouterCores: vRouterCores,
        powerSaving: powerSaving !== undefined ? powerSaving : currentPowerSaving,
        previous: {
          vRouterCores: currentVppCores,
          powerSaving: currentPowerSaving
        }
      }
    }, 200);
  } catch (e) {
    logger.error('Error updating hardware configuration', {
      params: { id, org, vRouterCores, powerSaving },
      err: e.message
    });
    return Service.rejectResponse(
      e.message || 'Internal Server Error',
      e.status || 500
    );
  }
};

module.exports = DevicesService;

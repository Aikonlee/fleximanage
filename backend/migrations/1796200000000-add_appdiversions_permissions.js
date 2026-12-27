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

const { membership } = require('../models/membership');
const { removePerms } = require('./utils/updatePerms');
const logger = require('../logging/logging')({
  module: module.filename,
  type: 'migration'
});

const ROLE_MASKS = [
  { to: 'account', role: 'owner', mask: 15 },
  { to: 'account', role: 'manager', mask: 15 },
  { to: 'group', role: 'manager', mask: 15 },
  { to: 'organization', role: 'manager', mask: 15 },
  { to: 'account', role: 'viewer', mask: 1 },
  { to: 'group', role: 'viewer', mask: 1 },
  { to: 'organization', role: 'viewer', mask: 1 }
];

async function up () {
  try {
    for (const { to, role, mask } of ROLE_MASKS) {
      await membership.updateMany(
        { to, role, 'perms.appDiversions': { $exists: false } },
        { $set: { 'perms.appDiversions': mask } },
        { upsert: false }
      );
    }
  } catch (err) {
    logger.error('Database migration failed', {
      params: {
        collections: ['membership'],
        operation: 'up',
        err: err.message
      }
    });
    throw err;
  }
}

async function down () {
  try {
    await removePerms(membership, 'appDiversions');
  } catch (err) {
    logger.error('Database migration failed', {
      params: {
        collections: ['membership', 'accesstokens'],
        operation: 'down',
        err: err.message
      }
    });
    throw err;
  }
}

module.exports = { up, down };

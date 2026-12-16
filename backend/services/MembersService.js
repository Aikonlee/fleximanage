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

const {
  membership,
  permissionMasks,
  preDefinedPermissions,
  validatePermissionCombination
} = require('../models/membership');
const logger = require('../logging/logging')({ module: module.filename, type: 'req' });
const mongoose = require('mongoose');
const configs = require('../configs')();
const randomKey = require('../utils/random-key');
const { RESET_PASSWORD_TTL_MS } = require('../utils/emailTokenExpiry');
// Invite links are accepted by the 1h reset-password $gte check. Dating the
// stamp (7 days - 1h) ahead keeps that check true for 7 days, so an unverified
// invitee is not locked out an hour later and can still set a password.
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const mailer = require('../utils/mailer')(
  configs.get('mailerHost'),
  configs.get('mailerPort'),
  configs.get('mailerBypassCert', 'boolean')
);
const webHooks = require('../utils/webhooks')();
const authSessions = require('../authSessions');
const Users = require('../models/users');
const Accounts = require('../models/accounts');
const Organizations = require('../models/organizations');
const { getUserOrganizations, getAccessTokenOrgList } = require('../utils/membershipUtils');
const mongoConns = require('../mongoConns.js')();
const NotificationsConf = require('../models/notificationsConf');
const users = require('../models/users');
const createError = require('http-errors');

class MembersService {
  /**
   * Select the API fields from mongo member Object list
   * @param {Object} items - mongodb members object
   */
  static selectMembersParams (items) {
    const pick = (...keys) => obj => keys.reduce((a, e) => {
      const objKeys = e.split('.');
      let val = obj[objKeys[0]];
      for (let i = 1; i < objKeys.length; i++) {
        if (val && objKeys[i] in val) val = val[objKeys[i]]; else val = null;
      };
      return { ...a, [objKeys.join('_')]: val };
    }, {});

    const response = items.map(mem => {
      const memItem = pick(
        '_id',
        'user._id',
        'user.name',
        'user.lastName',
        'user.email',
        'user.username',
        'user.jobTitle',
        'user.phoneNumber',
        'user.admin',
        'user.state',
        'to',
        'account.name',
        'account._id',
        'group',
        'organization.name',
        'organization._id',
        'role',
        'user.mfa.enabled'
      )(mem);

      memItem._id = memItem._id.toString();
      memItem.user__id = memItem.user__id.toString();
      memItem.account__id = memItem.account__id.toString();
      memItem.organization__id = (memItem.organization__id)
        ? memItem.organization__id.toString() : null;

      return memItem;
    });

    return response;
  }

  // check user parameters
  static checkMemberParameters (memberRequest, user) {
    if (
      !user._id ||
      !user.defaultAccount ||
      !user.defaultOrg ||
      !memberRequest.userPermissionTo ||
      !memberRequest.userRole ||
      !memberRequest.userEntity
    ) { return { status: false, error: 'Invitation Fields Error' }; }

    return validatePermissionCombination(memberRequest.userRole, memberRequest.userPermissionTo);
  };

  // check levels and relationships
  static async checkMemberLevel (
    permissionTo,
    permissionRole,
    permissionEntity,
    askingUserId,
    askingUserAccountId,
    targetUserMembership = null
  ) {
    try {
      // make sure user is only allowed to define membership under his view
      let verifyPromise = null;
      switch (permissionTo) {
        case 'account':
        // to=account, role=owner => user must be account owner
        // to=account, role=(manager or viewer) => user must be account owner or manager
        /* permission to:account
                  ┌──────────────────┐
                  │ permission:owner │
                  └─┬──────────────┬─┘
                    │              │
                yes │              │ no
                    │              │ (manager or viewer)
                    ▼              ▼
          user role=owner   ┌─────────────┐
                            │target user  │
                            │found        │
                            └─┬─────────┬─┘
                              │         │
                           no │         │ yes
                              │         │
                              │         │
                              │         ▼
                              │  ┌────────────┐
                              │  │target user │
                              │  │role = owner│
                              │  └─┬─────────┬┘
                              │    │         │
                              │ no │         │ yes
                              │    │         │ (degrade from owner to
                              │    │         │  manager or viewer)
                              ▼    ▼         ▼
                        user role=owner   user role=owner
                          or manager */

          verifyPromise = membership.findOne({
            user: askingUserId,
            account: askingUserAccountId,
            to: 'account',
            ...(permissionRole === 'owner' && { role: 'owner' }),
            ...(permissionRole !== 'owner' && (!targetUserMembership ||
              targetUserMembership.role !== 'owner') &&
            { $or: [{ role: 'owner' }, { role: 'manager' }] }),
            // make sure that only owners can change/delete other owners settings
            ...(permissionRole !== 'owner' && targetUserMembership &&
             targetUserMembership.role === 'owner' &&
            { role: 'owner' })
          });
          break;
        case 'group':
        // to=group, role=(manager or viewer) => user must be this
        // group manager or account owner/manager
          verifyPromise = membership.findOne({
            user: askingUserId,
            account: askingUserAccountId,
            $or: [
              { to: 'group', group: permissionEntity, role: 'manager' },
              { to: 'account', $or: [{ role: 'owner' }, { role: 'manager' }] }
            ]
          });
          break;
        case 'organization': {
          // make sure that the organization exists and belongs to the account of the asking user
          const org = await Organizations.findOne({
            _id: new mongoose.Types.ObjectId(permissionEntity),
            account: askingUserAccountId
          });
          if (!org) return null;
          // to=organization, role=(manager or viewer) => user must be this organization
          // manager or group manager for that organization or account owner/manager
          verifyPromise = membership.findOne({
            user: askingUserId,
            account: askingUserAccountId,
            $or: [
              {
                to: 'organization',
                organization: permissionEntity,
                role: 'manager'
              },
              { to: 'group', group: org.group, role: 'manager' },
              { to: 'account', $or: [{ role: 'owner' }, { role: 'manager' }] }
            ]
          });
        }
      }
      if (!verifyPromise) return null;
      const verified = await verifyPromise;
      if (!verified) return null;
      return true;
    } catch (err) {
      return null;
    }
  };

  static getMembershipQueryParams (
    existingUserId,
    askingUserMembership,
    memberRequest,
    registeredUserId,
    create) {
    if (existingUserId || registeredUserId) {
      return {
        ...(existingUserId) && { user: existingUserId },
        ...(registeredUserId) && { user: registeredUserId },
        account: askingUserMembership.defaultAccount._id,
        to: memberRequest.userPermissionTo,
        group: memberRequest.userPermissionTo === 'group'
          ? memberRequest.userEntity : '',
        organization: memberRequest.userPermissionTo === 'organization'
          ? memberRequest.userEntity : null,
        ...(create) && { role: memberRequest.userRole },
        ...(create) && {
          perms: preDefinedPermissions[
            memberRequest.userPermissionTo + '_' + memberRequest.userRole
          ]
        }
      };
    }
    throw new Error('Either an existing user ID or a new user ID must be provided');
  }

  /**
   * Get all Members
   *
   * offset Integer The number of items to skip before starting to collect the result set
   * limit Integer The numbers of items to return (optional)
   * returns List
   **/
  static async memberScopeQuery (user, id) {
    const query = {};
    if (id !== undefined) query._id = id;
    // App access keys are scoped to the key, not the creator's selected organization.
    if (user.accessToken) {
      const orgIds = await getAccessTokenOrgList(user, undefined, false);
      query.account = user.defaultAccount._id;
      query.$or = [
        { to: 'organization', organization: { $in: orgIds || [] } }
      ];
      return query;
    }
    return null;
  }

  static async membersGET ({ offset, limit }, { user }) {
    try {
      let userPromise = null;
      // Check the user permission:
      // Super admin can see all users across all accounts
      // Account owners or members should be able to see all account users + groups +
      // all organizations users. Organization members should be
      // able to see all organization users
      const accessScope = await MembersService.memberScopeQuery(user);
      if (accessScope) {
        userPromise = membership.find(accessScope);
      } else if (user.admin === true) {
        // Super admin: show all users from all accounts
        userPromise = membership.find({});
      } else if (user.perms.accounts & permissionMasks.get) {
        userPromise = membership.find({ account: user.defaultAccount._id });
      } else if (user.perms.organizations & permissionMasks.get) {
        userPromise = membership.find({
          account: user.defaultAccount._id,
          $or: [
            { to: 'organization', organization: user.defaultOrg._id },
            { to: 'group', group: user.defaultOrg.group }
          ]
        });
      }

      if (userPromise) {
        const memList = await userPromise
          .populate('user')
          .populate('account')
          .populate('organization');

        const response = MembersService.selectMembersParams(memList);

        return Service.successResponse(response);
      } else {
        return Service.successResponse([]);
      }
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Modify member
   *
   * id String Numeric ID of the account to modify
   * memberRequest MemberRequest  (optional)
   * returns Member
   **/
  static async membersIdPUT ({ id, ...memberRequest }, { user }) {
    try {
      if (user.accessToken) {
        return Service.rejectResponse('API credentials cannot access this resource', 403);
      }

      // Check that input parameters are OK
      const checkParams = MembersService.checkMemberParameters(memberRequest, user);
      if (checkParams.status === false) return Service.rejectResponse(checkParams.error, 400);

      const targetUserMembership = await membership.findOne({
        _id: id,
        account: user.defaultAccount._id
      });
      if (!targetUserMembership) throw createError(404, 'Member not found');
      // The affected user is the one recorded on the membership, never the request body.
      const targetUserId = targetUserMembership.user;

      // avoid giving the same user different roles in the same resource level
      const userMembershipInfo = await membership.findOne(
        MembersService.getMembershipQueryParams(
          targetUserId,
          user,
          memberRequest,
          null,
          false)
      );
      if (userMembershipInfo && userMembershipInfo._id.toString() !== String(id)) {
        const errMsg = `This user already has a role in this ${memberRequest.userPermissionTo},
         please delete or edit the existing role.`;
        throw createError(400, errMsg);
      }

      // make sure user is only allowed to define membership under his view
      const verified = await MembersService.checkMemberLevel(
        memberRequest.userPermissionTo,
        memberRequest.userRole,
        memberRequest.userEntity,
        user._id,
        user.defaultAccount._id,
        targetUserMembership
      );

      if (!verified) {
        throw createError(403, 'No sufficient permissions for this operation');
      }

      // Update
      const member = await membership.findOneAndUpdate(
        { _id: id, account: user.defaultAccount._id },
        {
          $set: {
            group: memberRequest.userPermissionTo === 'group' ? memberRequest.userEntity : '',
            organization: memberRequest.userPermissionTo === 'organization'
              ? memberRequest.userEntity : null,
            to: memberRequest.userPermissionTo,
            role: memberRequest.userRole,
            perms: preDefinedPermissions[
              memberRequest.userPermissionTo + '_' + memberRequest.userRole
            ]
          }
        },
        { upsert: false, new: true, runValidators: true })
        .populate('user')
        .populate('account')
        .populate('organization');

      if (!member) {
        throw (new Error('Member not found'));
      }

      // Permissions changed: invalidate every session of the membership's user.
      const memberUserId = member.user?._id ?? targetUserId;
      await authSessions.revokeAll(memberUserId);

      // Verify if default organization still accessible by the
      // user after the change, if not switch to another org
      const _user = await Users.findOne({ _id: memberUserId })
        .populate('defaultAccount');
      if (!_user) {
        throw (new Error('User not found'));
      }

      if (_user.defaultAccount &&
        _user.defaultAccount._id.toString() === user.defaultAccount._id.toString()) {
        const orgs = await getUserOrganizations(_user);
        const org = orgs[_user.defaultOrg];
        if (!org) {
          // Get the first org available for this user
          const org0 = orgs[Object.keys(orgs)[0]] || null;
          await Users.updateOne({ _id: memberUserId }, { defaultOrg: org0._id });
        }
      }

      const response = MembersService.selectMembersParams([member]);

      return Service.successResponse(response[0]);
    } catch (err) {
      logger.error('Error updating user', {
        params: {
          memberId: id,
          reason: err.message
        }
      });
      return Service.rejectResponse(
        err.message || 'Internal Server Error',
        err.status || 500
      );
    }
  }

  /**
   * Retrieve Member
   * id String numeric ID of the account to modify
   * returns Member
   */
  static async membersIdGET ({ id }, { user }) {
    let userPromise = null;
    // Check the user permission:
    // Account owners or members should be able to see all account users
    // + groups + all organizations users. Organization members should
    //  be able to see all organization users.
    // An app access key uses its own org list, not the creator's defaultOrg.
    const accessScope = await MembersService.memberScopeQuery(user, id);
    if (accessScope) {
      userPromise = membership.find(accessScope);
    } else if (user.perms.accounts & permissionMasks.get) {
      userPromise = membership.find({
        _id: id,
        account: user.defaultAccount._id
      });
    } else if (user.perms.organizations & permissionMasks.get) {
      userPromise = membership.find({
        _id: id,
        account: user.defaultAccount._id,
        $or: [{
          to: 'organization',
          organization: user.defaultOrg._id
        }, {
          to: 'group',
          group: user.defaultOrg.group
        }]
      });
    }

    if (userPromise) {
      const memList = await userPromise.populate('user')
        .populate('account')
        .populate('organization');

      const response = MembersService.selectMembersParams(memList);

      return Service.successResponse(response, 200);
    } else {
      return Service.successResponse([]);
    }
  }

  /**
   * Delete member
   *
   * id String Numeric ID of the account to delete
   * returns Member
   **/
  static async membersIdDELETE ({ id }, { user }) {
    try {
      if (user.accessToken) {
        return Service.rejectResponse('API credentials cannot access this resource', 403);
      }

      // Find member id data (the member that we ask to delete)
      // Super admins can delete memberships from any account
      const query = { _id: id };
      if (user.admin !== true) {
        query.account = user.defaultAccount._id;
      }
      
      const membershipData = await membership.findOne(query);

      if (!membershipData) {
        return Service.rejectResponse(
          "Couldn't find membership data" + (user.admin !== true ? ' in your account' : ''), 400);
      }

      const userToDeleteId = membershipData.user;
      
      // Check if the user to delete is a super admin
      const userToDelete = await Users.findById(userToDeleteId).select('admin');
      if (userToDelete && userToDelete.admin === true) {
        return Service.rejectResponse(
          'Cannot delete super administrator. ' +
          'Super admins can only be managed through system configuration.',
          403
        );
      }

      // Don't allow to delete self
      if (user._id.toString() === userToDeleteId.toString()) {
        return Service.rejectResponse('User cannot delete itself', 400);
      }

      // Check that current user is allowed to delete member
      // Super admins bypass permission checks
      if (user.admin !== true) {
        const verified = await MembersService.checkMemberLevel(
          membershipData.to,
          membershipData.role,
          (membershipData.to === 'organization')
            ? membershipData.organization : membershipData.group,
          user._id,
          user.defaultAccount._id,
          membershipData
        );
        if (!verified) {
          return Service.rejectResponse(
            'No sufficient permissions for this operation', 400);
        }
      }

      // Note: Removed the "last owner" check to allow deletion of all non-admin users
      // Super admins can delete any user (except other super admins and themselves)
      // This may result in accounts with no owners, which is acceptable for this system

      // If user has other permissions on the same account, keep the account and set org to null
      // If user has permissions to other account, switch the account and set org to null
      // Otherwise, set both the account and org to null,
      //   this will not allow the user to make operations or login
      const userAccountPipeline = [
        { $match: { user: userToDeleteId } },
        {
          $group: {
            _id: '$account',
            count: { $sum: 1 }
          }
        }
      ];
      const userAccounts = await membership.aggregate(userAccountPipeline).allowDiskUse(true);
      const curAccountIndex = userAccounts.findIndex((m) => m._id.equals(membershipData.account));
      if (curAccountIndex === -1) throw (new Error('User account was not found'));
      const curAccountUserCount = userAccounts[curAccountIndex];
      if (curAccountUserCount.count > 1) {
        // user has other permissions for this account, keep it and set org to null
        // This will find another organization on next request
        await Users.updateOne({ _id: userToDeleteId }, { defaultOrg: null });
      } else if (userAccounts.length > 1) {
        // user has permission ot other account, switch to it
        const otherUserAccount = userAccounts.find((m) => !m._id.equals(membershipData.account));
        await Users.updateOne({ _id: userToDeleteId },
          { defaultAccount: otherUserAccount._id, defaultOrg: null });
      } else {
        // No account found for the user, reset both account and organization
        await Users.updateOne({ _id: userToDeleteId },
          { defaultAccount: null, defaultOrg: null });
      }

      // Delete membership entry, user may have other permissions to that account
      await membership.deleteOne({
        _id: id,
        account: membershipData.account
      });

      // The membership (and possibly defaultAccount) changed: revoke every session of
      // the user, including sessions bound to the account they were removed from.
      if (userToDelete) await authSessions.revokeAll(userToDeleteId);

      const userDoc = await users.findOne({ _id: userToDeleteId });
      const userOrgList = await getUserOrganizations(userDoc);
      const userOrgsIds = Object.keys(userOrgList);
      // Stop receiving email notifications from previous organizations
      await NotificationsConf.updateMany(
        {
          $or: [
            { signedToCritical: userToDeleteId },
            { signedToWarning: userToDeleteId },
            { signedToDaily: userToDeleteId }
          ],
          org: { $nin: userOrgsIds }
        },
        {
          $pull: {
            signedToCritical: userToDeleteId,
            signedToWarning: userToDeleteId,
            signedToDaily: userToDeleteId
          }
        }
      );

      return Service.successResponse(null, 204);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Create new member
   *
   * memberRequest MemberRequest  (optional)
   * returns Member
   **/
  static async membersPOST (memberRequest, { user, restUiUrl }) {
    let session;
    try {
      if (user.accessToken) {
        return Service.rejectResponse('API credentials cannot access this resource', 403);
      }

      // Check that input parameters are OK
      const checkParams = MembersService.checkMemberParameters(memberRequest, user);
      if (checkParams.status === false) return Service.rejectResponse(checkParams.error, 400);

      // Check if user don't add itself
      if (user.email === memberRequest.email) {
        return Service.rejectResponse('You can not add yourself', 500);
      }

      // make sure user is only allowed to define membership under his view
      const verified = await MembersService.checkMemberLevel(
        memberRequest.userPermissionTo,
        memberRequest.userRole,
        memberRequest.userEntity,
        user._id,
        user.defaultAccount._id,
        null
      );
      if (!verified) {
        return Service.rejectResponse(
          'No sufficient permissions for this operation', 400);
      }

      // Add user
      let registerUser = null;
      const resetPWKey = randomKey(30);

      session = await mongoConns.getMainDB().startSession();
      await session.startTransaction();

      // Create a new unverified user
      // Associate to account and current organization
      const existingUser = await Users.findOne({ username: memberRequest.email }).session(session);
      if (!existingUser) {
        registerUser = new Users({
          username: memberRequest.email,
          name: memberRequest.userFirstName,
          lastName: memberRequest.userLastName,
          email: memberRequest.email,
          jobTitle: memberRequest.userJobTitle,
          phoneNumber: '',
          admin: false,
          state: 'unverified',
          emailTokens: {
            verify: '',
            invite: '',
            resetPassword: resetPWKey,
            resetPasswordIssuedAt: new Date(Date.now() + (INVITE_TTL_MS - RESET_PASSWORD_TTL_MS))
          },
          defaultAccount: user.defaultAccount._id,
          defaultOrg: memberRequest.userPermissionTo === 'organization'
            ? memberRequest.userEntity : null
          // null will try to find a valid organization on login
        });
        registerUser.validate();

        // Set random password for that user
        if (registerUser) {
          await registerUser.setPassword(randomKey(10));
        }
      } else {
        // avoid giving the same user different roles in the same resource level
        const userMembershipInfo = await membership.findOne(
          MembersService.getMembershipQueryParams(
            existingUser._id,
            user,
            memberRequest,
            null,
            false)
        );
        if (userMembershipInfo) {
          const errMsg = `This user already has a role in this ${memberRequest.userPermissionTo}
           , please delete or edit the existing role.`;
          return Service.rejectResponse(errMsg, 400);
        }
      }

      const registeredMember = await membership.create([
        MembersService.getMembershipQueryParams(
          existingUser ? existingUser._id : null,
          user,
          memberRequest,
          registerUser ? registerUser._id : null,
          true)
      ], { session: session });

      if (registerUser) {
        registerUser.$session(session);
        registerUser.save();
      };

      const populatedMember = await registeredMember[0]
        .populate('account')
        .populate('organization')
        ;
      populatedMember.user = existingUser || registerUser;

      // Send email
      await mailer.sendMailHTML(
        configs.get('mailerEnvelopeFromAddress'),
        configs.get('mailerFromAddress'),
        memberRequest.email,
        `You are invited to a ${configs.get('companyName')} ${memberRequest.userPermissionTo}`,
        (`<h2>${configs.get('companyName')} ${memberRequest.userPermissionTo} Invitation</h2>
        <b>You have been invited to a ${configs.get('companyName')}
        company ${memberRequest.userPermissionTo} named
        '${memberRequest.userPermissionTo === 'group'
        ? populatedMember.group : populatedMember[memberRequest.userPermissionTo].name}'
          by ${user.username} . </b>`) + ((registerUser)
          ? `<b>Click below to set your password</b>
        <p><a href="${restUiUrl}/reset-password?id=${
          registerUser._id
        }#t=${resetPWKey}">
          <button style="color:#fff;background-color:#F99E5B;
          border-color:#F99E5B;font-weight:400;text-align:center;
          vertical-align:middle;border:1px solid transparent;
          padding:.375rem .75rem;font-size:1rem;
          line-height:1.5;border-radius:.25rem;
          cursor:pointer">Set Password</button></a></p>`
          // eslint-disable-next-line max-len
          : `<br>You can login to <a href=${restUiUrl}>flexiManage</a> with your current account credentials to access it.</br>`) +
          (`<p>Your friends @ ${configs.get('companyName')}</p>`));

      await session.commitTransaction();
      session = null;

      // An existing user gained a membership: drop sessions carrying the old privileges.
      if (existingUser) await authSessions.revokeAll(existingUser._id);

      // Send webhooks only for users invited as account owners
      // changing the user role later will not send another hook
      if (memberRequest.userPermissionTo === 'account' &&
        memberRequest.userRole === 'owner') {
        // Trigger web hook
        const webHookMessage = {
          account: user.defaultAccount.name,
          firstName: (existingUser) ? existingUser.name : memberRequest.userFirstName,
          lastName: (existingUser) ? existingUser.lastName : memberRequest.userLastName,
          email: memberRequest.email,
          country: user.defaultAccount.country,
          jobTitle: (existingUser) ? existingUser.jobTitle : memberRequest.userJobTitle,
          phoneNumber: (existingUser) ? existingUser.phoneNumber : '',
          companySize: user.defaultAccount.companySize,
          usageType: user.defaultAccount.serviceType,
          numSites: user.defaultAccount.numSites,
          companyType: '',
          companyDesc: '',
          state: (existingUser) ? existingUser.state : 'unverified'
        };
        if (!await webHooks.sendToWebHook(configs.get('webHookAddUserUrl'),
          webHookMessage,
          configs.get('webHookAddUserSecret'))) {
          logger.error('Web hook call failed', { params: { message: webHookMessage } });
        }
      } else {
        logger.info('New invited user, webhook not sent - not account owner', {
          params: {
            email: memberRequest.email,
            to: memberRequest.userPermissionTo,
            role: memberRequest.userRole
          }
        });
      }
      const response = MembersService.selectMembersParams([populatedMember]);
      const response0 = response[0];
      return Service.successResponse(response0, 201);
    } catch (e) {
      if (session) session.abortTransaction();
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  /**
   * Reset member mfa
   * id String numeric ID of the user to reset MFA for
   * returns 204
   */
  static async membersIdResetMfaPOST ({ id }, { user }) {
    try {
      // Lazy-require to avoid loading the auth module at service module-load time.
      const { hasRecentReauth, isAppCredential } = require('../authenticate');
      if (isAppCredential(user)) {
        return Service.rejectResponse('API credentials cannot access this resource', 403);
      }
      if (!hasRecentReauth(user)) {
        return Service.rejectResponse(
          'Recent reauthentication is required for this operation',
          403
        );
      }

      // user can reset MFA for himself only.
      // Account owner can reset 2fa for users that are members of the account he owns.
      const isSelf = user._id.toString() === String(id);
      let targetId;
      let currentAuthVersion;
      if (isSelf) {
        targetId = user._id;
        currentAuthVersion = user.authVersion ?? 0;
      } else {
        const accountId = user.defaultAccount?._id;
        if (!accountId || !mongoose.isValidObjectId(id)) {
          return Service.rejectResponse('No sufficient permissions for this operation', 400);
        }
        // The caller must own the account AND the target must belong to that same account.
        const [isAccountOwner, targetMembership] = await Promise.all([
          membership.findOne({
            user: user._id,
            account: accountId,
            to: 'account',
            role: 'owner'
          }),
          membership.findOne({ user: id, account: accountId })
        ]);
        if (!isAccountOwner || !targetMembership) {
          return Service.rejectResponse('No sufficient permissions for this operation', 400);
        }
        const existingTarget = await Users.findOne({ _id: id }, { _id: 1, authVersion: 1 });
        if (!existingTarget) return Service.rejectResponse('User not found', 404);
        targetId = existingTarget._id ?? id;
        currentAuthVersion = existingTarget.authVersion ?? 0;
      }

      const versionFilter = currentAuthVersion === 0
        ? { _id: targetId, $or: [{ authVersion: 0 }, { authVersion: { $exists: false } }] }
        : { _id: targetId, authVersion: currentAuthVersion };

      // Atomically reset user MFA settings and increment authVersion on matching version.
      const target = await Users.findOneAndUpdate(
        versionFilter,
        {
          $set: {
            mfa: {
              enabled: false,
              secret: null,
              unverifiedSecrets: [],
              recoveryCodes: []
            }
          },
          $inc: { authVersion: 1 }
        },
        { upsert: false, new: true }
      );
      if (!target) {
        return Service.rejectResponse('Conflict: user authentication state changed', 409);
      }

      // Invalidate all prior sessions of the target; no replacement token is issued.
      await authSessions.revokeAll(target._id, {
        incrementAuthVersion: false,
        expectedAuthVersion: target.authVersion
      });

      return Service.successResponse(null, 204);
    } catch (e) {
      return Service.rejectResponse(
        e.message || 'Internal Server Error',
        e.status || 500
      );
    }
  }

  static async membersOptionsTypeGET ({ type }, { user }) {
    if (type === 'account') {
      return Service.successResponse([{
        id: user.defaultAccount._id,
        value: user.defaultAccount.name
      }]);
    }

    let optionField = '';
    if (type === 'group') optionField = 'group';
    else if (type === 'organization') optionField = 'name';

    const account = await Accounts.find({ _id: user.defaultAccount._id }).populate('organizations');
    const orgList = await getUserOrganizations(user);
    const orgListValues = Object.values(orgList);
    const orgIds = new Set(orgListValues.map(org => org.id));
    const uniques = {};

    account[0].organizations.forEach((org) => {
      if (orgIds.has(org.id)) {
        uniques[type === 'organization' ? org._id : org[optionField]] = org[optionField];
      }
    });

    const result = Object.keys(uniques).map((key) => {
      return {
        id: key,
        value: uniques[key]
      };
    });
    return Service.successResponse(result);
  }
}

module.exports = MembersService;

/** @jest-environment node */
const mongoose = require('mongoose');

jest.mock('../models/organizations', () => ({ find: jest.fn() }));
jest.mock('../models/users', () => ({}));
jest.mock('../models/membership', () => ({
  membership: {
    find: jest.fn(),
    findOne: jest.fn(),
    distinct: jest.fn()
  }
}));
jest.mock('../tokens', () => ({ getToken: jest.fn() }));
jest.mock('../logging/logging', () => () => ({
  error: jest.fn()
}));

const organizations = require('../models/organizations');
const { membership } = require('../models/membership');
const {
  getAccessTokenOrgList,
  getUserAccounts,
  getUserOrganizations,
  getUserOrgByID
} = require('../utils/membershipUtils');

const accountId = new mongoose.Types.ObjectId();
const northOrgId = new mongoose.Types.ObjectId();
const southOrgId = new mongoose.Types.ObjectId();
const otherOrgId = new mongoose.Types.ObjectId();
const orgs = [
  { _id: northOrgId, account: accountId, group: 'North', name: 'North org' },
  { _id: southOrgId, account: accountId, group: 'South', name: 'South org' },
  { _id: otherOrgId, account: accountId, group: 'North', name: 'Other org' }
];

const query = value => {
  const promise = Promise.resolve(value);
  const chain = {
    skip: () => chain,
    limit: () => chain,
    populate: () => chain,
    lean: () => chain,
    then: (resolve, reject) => promise.then(resolve, reject)
  };
  return chain;
};

const makeUser = extra => ({
  _id: new mongoose.Types.ObjectId(),
  accessToken: true,
  role: 'manager',
  defaultAccount: {
    _id: accountId,
    name: 'Scoped account',
    forceMfa: false,
    organizations: [northOrgId, southOrgId, otherOrgId]
  },
  ...extra
});

beforeEach(() => {
  jest.clearAllMocks();
  organizations.find.mockImplementation(filter => {
    let rows = orgs;
    if (filter.account) {
      rows = rows.filter(org => String(org.account) === String(filter.account));
    }
    if (filter._id?.$in) {
      rows = rows.filter(org => filter._id.$in.some(id => String(id) === String(org._id)));
    }
    if (filter.group) rows = rows.filter(org => org.group === filter.group);
    return query(rows);
  });
  membership.find.mockImplementation(() => query([]));
});

describe('UI organization-required access', () => {
  const uiUser = () => ({
    _id: new mongoose.Types.ObjectId(),
    accessToken: false,
    defaultAccount: { _id: accountId, organizations: [northOrgId] },
    defaultOrg: { _id: northOrgId }
  });

  beforeEach(() => {
    membership.find.mockImplementation((_filter, _projection) =>
      query([{
        to: 'organization',
        organization: northOrgId,
        role: currentRole
      }]));
  });

  let currentRole;

  test('viewer keeps view access but receives no result for modify access', async () => {
    currentRole = 'viewer';
    const user = uiUser();
    await expect(getAccessTokenOrgList(user, null, true, null, '', false))
      .resolves.toEqual([String(northOrgId)]);
    await expect(getAccessTokenOrgList(user, null, true, null, '', true))
      .resolves.toEqual([]);
  });

  test.each(['manager', 'owner'])('%s can modify the default organization', async role => {
    currentRole = role;
    await expect(getAccessTokenOrgList(uiUser(), null, true, null, '', true))
      .resolves.toEqual([String(northOrgId)]);
  });

  test('access keys still require an explicit org for organization-required access', async () => {
    const token = makeUser({
      tokenTo: 'organization',
      tokenOrganization: String(northOrgId)
    });
    await expect(getAccessTokenOrgList(token, null, true, null, '', true))
      .rejects.toThrow('Organization query parameter must be specified for this operation');
    await expect(getAccessTokenOrgList(token, String(northOrgId), true, null, '', false))
      .resolves.toEqual([String(northOrgId)]);
  });
});

describe('access key scope in user organization and account lists', () => {
  test('organization-scoped keys only list their organization', async () => {
    const user = makeUser({
      tokenTo: 'organization',
      tokenOrganization: String(southOrgId)
    });
    const result = await getUserOrganizations(user);
    expect(Object.keys(result)).toEqual([String(southOrgId)]);
    await expect(getUserOrgByID(user, String(northOrgId))).resolves.toEqual([]);
  });

  test('group-scoped keys only list organizations in their group', async () => {
    const user = makeUser({
      tokenTo: 'group',
      tokenGroup: 'North'
    });
    const result = await getUserOrganizations(user);
    expect(Object.keys(result).sort()).toEqual(
      [String(northOrgId), String(otherOrgId)].sort());
  });

  test('account-scoped keys list organizations and only their scoped account', async () => {
    const user = makeUser({
      tokenTo: 'account',
      role: 'owner'
    });
    const result = await getUserOrganizations(user);
    expect(Object.keys(result).sort()).toEqual(
      [String(northOrgId), String(southOrgId), String(otherOrgId)].sort());
    await expect(getUserAccounts(user)).resolves.toEqual([{
      _id: String(accountId),
      name: 'Scoped account',
      forceMfa: false
    }]);
    expect(membership.find).not.toHaveBeenCalled();
  });

  test.each(['group', 'organization'])(
    '%s-scoped keys do not enumerate accounts', async tokenTo => {
      await expect(getUserAccounts(makeUser({ tokenTo }))).resolves.toEqual([]);
      expect(membership.find).not.toHaveBeenCalled();
    });
});

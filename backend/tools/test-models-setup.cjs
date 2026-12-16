// Jest 29 cannot run the driver’s dynamic import of os. Load only that module via Node
// so BSON values and application code still share the same Date and Map constructors.
jest.mock('mongodb/lib/runtime_adapters', () =>
  process.getBuiltinModule('module').createRequire(__filename)('mongodb/lib/runtime_adapters'));
// Load the maintained ESM library through Node rather than Jest 29's CJS loader.
jest.mock('cidr-tools', () => process.getBuiltinModule('module').createRequire(__filename)('cidr-tools'));
// Schema validation must never open a network connection or select a live database.
jest.mock('../mongoConns', () => {
  const mongoose = require('mongoose');
  const main = mongoose.createConnection();
  const analytics = mongoose.createConnection();
  const vpn = mongoose.createConnection();
  return () => ({ getMainDB: () => main, getAnalyticsDB: () => analytics, getVpnDB: () => vpn });
});

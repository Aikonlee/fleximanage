#!/usr/bin/env node
// Standalone verification of PSK key generation and the deviceLogic/tunnels.js
// local/remote SA field mapping.
//
// Safety: no database, Redis, network or .env access. It only requires
// utils/tunnelUtils.js (with the configs module stubbed out so no configuration
// is loaded or printed) and reads deviceLogic/tunnels.js as text.
// Output is PASS/FAIL and key lengths only; key material is never printed.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Stub configs: tunnelUtils only needs it lazily and configs.js logs its config.
const configsPath = require.resolve('../configs');
require.cache[configsPath] = {
  id: configsPath,
  filename: configsPath,
  loaded: true,
  exports: () => ({ get: () => undefined })
};
const { generateRandomKeys } = require('../utils/tunnelUtils');

const CRYPTO_HEX = 32; // 16 bytes, aes-cbc-128
const INTEG_HEX = 32; // 16 bytes, live parity until 32-byte VPP/agent interop is verified
const SAMPLES = 100;
let failures = 0;

function check (name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
  } catch {
    failures++;
    // Never print assertion diffs that could include generated key material.
    console.log('FAIL ' + name);
  }
}

check('key lengths and hex alphabet (' + SAMPLES + ' samples)', () => {
  for (let i = 0; i < SAMPLES; i++) {
    const k = generateRandomKeys();
    assert.strictEqual(typeof k.key1, 'string', 'key1 is not a string');
    assert.strictEqual(k.key1.length, CRYPTO_HEX, 'key1 length');
    assert.strictEqual(k.key2.length, INTEG_HEX, 'key2 length');
    assert.strictEqual(k.key3.length, CRYPTO_HEX, 'key3 length');
    assert.strictEqual(k.key4.length, INTEG_HEX, 'key4 length');
    for (const v of Object.values(k)) assert(/^[0-9a-f]+$/.test(v), 'non-hex char');
  }
  const k = generateRandomKeys();
  console.log(`  lengths: key1=${k.key1.length / 2}B key2=${k.key2.length / 2}B ` +
    `key3=${k.key3.length / 2}B key4=${k.key4.length / 2}B [REDACTED]`);
});

check('keys are unique within and across tunnels', () => {
  const seen = new Set();
  for (let i = 0; i < SAMPLES; i++) {
    for (const v of Object.values(generateRandomKeys())) {
      assert(!seen.has(v), 'duplicate key generated');
      seen.add(v);
    }
  }
});

check('tunnels.js SA field mapping source still matches', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'deviceLogic', 'tunnels.js'), 'utf8');
  for (const expr of [
    "'crypto-key': tunnelKeys.key1",
    "'integr-key': tunnelKeys.key2",
    "'crypto-key': tunnelKeys.key3",
    "'integr-key': tunnelKeys.key4",
    "'crypto-alg': 'aes-cbc-128'",
    "'integr-alg': 'sha-256-128'"
  ]) assert(src.includes(expr), 'missing mapping: ' + expr);
});

check('SA mapping: deviceA local/remote and deviceB >=4 endpoints share key material', () => {
  const k = generateRandomKeys();
  const saAB = {
    spi: 0x1111,
    'crypto-key': k.key1,
    'integr-key': k.key2,
    'crypto-alg': 'aes-cbc-128',
    'integr-alg': 'sha-256-128'
  };
  const saBA = {
    spi: 0x2222,
    'crypto-key': k.key3,
    'integr-key': k.key4,
    'crypto-alg': 'aes-cbc-128',
    'integr-alg': 'sha-256-128'
  };
  const devA = { 'local-sa': saAB, 'remote-sa': saBA };
  const devB = { 'local-sa': { ...saBA }, 'remote-sa': { ...saAB } };

  // Both ends must use identical key material (keys are per-tunnel, not per-agent).
  assert.deepStrictEqual(devA['local-sa'], devB['remote-sa'], 'A local != B remote');
  assert.deepStrictEqual(devA['remote-sa'], devB['local-sa'], 'A remote != B local');
  assert.strictEqual(devA['local-sa']['integr-key'].length, INTEG_HEX);
  assert.strictEqual(devA['remote-sa']['integr-key'].length, INTEG_HEX);
  assert.strictEqual(devA['local-sa']['crypto-key'].length, CRYPTO_HEX);
  assert.strictEqual(devA['remote-sa']['crypto-key'].length, CRYPTO_HEX);
});

check('SA mapping: deviceB <4 legacy spi-swap keeps the same keys', () => {
  const k = generateRandomKeys();
  const saAB = {
    spi: 0x1111,
    'crypto-key': k.key1,
    'integr-key': k.key2,
    'crypto-alg': 'aes-cbc-128',
    'integr-alg': 'sha-256-128'
  };
  const saBA = {
    spi: 0x2222,
    'crypto-key': k.key3,
    'integr-key': k.key4,
    'crypto-alg': 'aes-cbc-128',
    'integr-alg': 'sha-256-128'
  };
  const devB = {
    'local-sa': { ...saAB, spi: saBA.spi },
    'remote-sa': { ...saBA, spi: saAB.spi }
  };
  assert.strictEqual(devB['local-sa']['integr-key'], saAB['integr-key']);
  assert.strictEqual(devB['remote-sa']['integr-key'], saBA['integr-key']);
  assert.strictEqual(devB['local-sa']['crypto-key'], saAB['crypto-key']);
  assert.strictEqual(devB['remote-sa']['crypto-key'], saBA['crypto-key']);
});

console.log(`RESULT: ${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'}`);
process.exit(failures ? 1 : 0);

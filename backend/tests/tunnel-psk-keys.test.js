/** @jest-environment node */
'use strict';

// Isolated: configs is mocked so no environment/config is loaded or printed.
jest.mock('../configs', () => () => ({ get: () => undefined }));

const { generateRandomKeys } = require('../utils/tunnelUtils');

const CRYPTO_HEX = 32; // 16 bytes, aes-cbc-128
const INTEG_HEX = 32; // 16 bytes, live parity until 32-byte VPP/agent interop is verified

describe('generateRandomKeys', () => {
  test('returns exactly key1..key4 as strings', () => {
    const keys = generateRandomKeys();
    expect(Object.keys(keys).sort()).toEqual(['key1', 'key2', 'key3', 'key4']);
    Object.values(keys).forEach(v => expect(typeof v).toBe('string'));
  });

  test('crypto keys (key1/key3) are 16 bytes = 32 lowercase hex chars', () => {
    for (let i = 0; i < 50; i++) {
      const { key1, key3 } = generateRandomKeys();
      expect(key1).toMatch(/^[0-9a-f]{32}$/);
      expect(key3).toMatch(/^[0-9a-f]{32}$/);
      expect(key1).toHaveLength(CRYPTO_HEX);
    }
  });

  test('integrity keys (key2/key4) are 16 bytes = 32 lowercase hex chars (live parity)', () => {
    for (let i = 0; i < 50; i++) {
      const { key2, key4 } = generateRandomKeys();
      expect(key2).toMatch(/^[0-9a-f]{32}$/);
      expect(key4).toMatch(/^[0-9a-f]{32}$/);
      expect(key2).toHaveLength(INTEG_HEX);
    }
  });

  test('keys are unique within a set and across 200 sets', () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      Object.values(generateRandomKeys()).forEach(v => {
        expect(seen.has(v)).toBe(false);
        seen.add(v);
      });
    }
    expect(seen.size).toBe(800);
  });

  test('uses the full hex alphabet (not a truncated/constant source)', () => {
    const chars = new Set();
    for (let i = 0; i < 50; i++) {
      Object.values(generateRandomKeys()).forEach(v => v.split('').forEach(c => chars.add(c)));
    }
    expect(chars.size).toBe(16);
  });
});

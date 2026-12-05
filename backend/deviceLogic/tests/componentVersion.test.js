'use strict';

const { compareVersions } = require('../componentVersion');

describe('compareVersions', () => {
  test('compares the numeric core', () => {
    expect(compareVersions('6.6.7-1', '6.6.2')).toBeGreaterThan(0);
    expect(compareVersions('6.6.2', '6.6.7-1')).toBeLessThan(0);
    expect(compareVersions('6.6.10', '6.6.9')).toBeGreaterThan(0);
    expect(compareVersions('6.6.9', '6.6.10')).toBeLessThan(0);
  });

  test('handles release versus prerelease builds', () => {
    expect(compareVersions('6.6.7', '6.6.7-1')).toBeGreaterThan(0);
    expect(compareVersions('6.6.7-1', '6.6.7')).toBeLessThan(0);
    expect(compareVersions('6.6.7-2', '6.6.7-1')).toBeGreaterThan(0);
  });

  test('treats missing and empty versions as oldest', () => {
    expect(compareVersions('', '6.6.7-1')).toBeLessThan(0);
    expect(compareVersions(undefined, '6.6.7-1')).toBeLessThan(0);
    expect(compareVersions('', '')).toBe(0);
    expect(compareVersions(undefined, undefined)).toBe(0);
  });

  test('returns zero for identical versions', () => {
    expect(compareVersions('6.6.7-1', '6.6.7-1')).toBe(0);
    expect(compareVersions('6.6.7', '6.6.7')).toBe(0);
  });
});

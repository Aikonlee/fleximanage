'use strict';

const { resolve } = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

jest.mock('child_process', () => ({ spawn: jest.fn() }));

const { spawn } = require('child_process');
const { verifyCandidate } = require('../ComponentReleaseVerifier');

const options = {
  pythonPath: '/configured/bin/python3',
  verifierPath: resolve(__dirname, '../component-release/verify_component.py'),
  keyringPath: resolve(__dirname, '../component-release/pinned-release-key.gpg')
};
const candidate = {
  device_release: '6.6.7',
  component_version: '6.6.7-1',
  package: 'flexiwan-agent',
  architecture: 'amd64',
  sha256: '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e',
  filename: 'pool/main/f/flexiwan-agent/' +
      '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e/' +
      'flexiwan-agent_amd64.deb',
  signing_fingerprint: '9C855899E18B3020823AFDF1B0664CC7C45B00BD',
  debUrl: 'https://deb.opensource-opennetworking.org/current/pool/main/' +
      'f/flexiwan-agent/' +
      '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e/' +
      'flexiwan-agent_amd64.deb'
};

let child;

beforeEach(() => {
  child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = jest.fn();
  spawn.mockReset().mockReturnValue(child);
});

afterEach(() => {
  jest.useRealTimers();
});

function closeWith (output, code = 0, signal = null) {
  child.stdout.end(output);
  child.stderr.end();
  child.emit('close', code, signal);
}

test('returns the validated candidate after a successful exit', async () => {
  const result = verifyCandidate(options);
  expect(spawn).toHaveBeenCalledWith(
    options.pythonPath,
    ['-I', options.verifierPath, '--keyring', options.keyringPath],
    { shell: false, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const output = JSON.stringify(candidate);
  child.stdout.write(output.slice(0, 50));
  closeWith(output.slice(50) + '\n');
  await expect(result).resolves.toEqual(candidate);
});

test.each(['pythonPath', 'verifierPath', 'keyringPath'])(
  'fails closed before spawning when %s is omitted or relative', async (path) => {
    for (const value of [undefined, 'relative/path']) {
      await expect(verifyCandidate({ ...options, [path]: value })).rejects.toThrow(/Absolute/);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

test('rejects a child process error', async () => {
  const result = verifyCandidate(options);
  const error = new Error('spawn failed');
  child.emit('error', error);
  child.emit('close', -2, null);
  await expect(result).rejects.toBe(error);
});

test('kills the verifier at the deadline even if the child never closes', async () => {
  jest.useFakeTimers();
  const result = verifyCandidate({ ...options, timeoutMs: 100 });
  const rejection = expect(result).rejects.toThrow(/timed out/);
  jest.advanceTimersByTime(100);
  await rejection;
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
});

test('kills the verifier when combined stdout and stderr exceed the limit', async () => {
  const result = verifyCandidate({ ...options, maxOutputBytes: 8 });
  child.stdout.write('abcd');
  child.stderr.write('12345');
  await expect(result).rejects.toThrow(/output limit/);
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
});

test.each([
  ['component_version', '6.6.7-2'],
  ['signing_fingerprint', '0'.repeat(40)],
  ['sha256', '0'.repeat(64)],
  ['package', 'another-package'],
  ['device_release', '6.6.8'],
  ['architecture', 'arm64'],
  ['filename', 'pool/../candidate.deb']
])('rejects a mismatched or invalid %s', async (field, value) => {
  const result = verifyCandidate(options);
  closeWith(JSON.stringify({ ...candidate, [field]: value }));
  await expect(result).rejects.toThrow(/Invalid component verifier output/);
});

test.each([
  ['malformed JSON', '{broken'],
  ['an unexpected field', JSON.stringify({ ...candidate, extra: true })],
  ['invalid UTF-8', Buffer.from([0xff])]
])('rejects %s', async (_description, output) => {
  const result = verifyCandidate(options);
  closeWith(output);
  await expect(result).rejects.toThrow(/Invalid component verifier output/);
});

test.each([
  [1, null],
  [null, 'SIGTERM']
])('rejects exit code %s and signal %s even with valid stdout', async (code, signal) => {
  const result = verifyCandidate(options);
  closeWith(JSON.stringify(candidate), code, signal);
  await expect(result).rejects.toThrow(/exited unsuccessfully/);
});

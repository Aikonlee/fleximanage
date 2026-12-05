'use strict';

const { spawn } = require('child_process');
const { isAbsolute } = require('path');
const { TextDecoder } = require('util');

const REPOSITORY = 'https://deb.opensource-opennetworking.org/current';

const expected = Object.freeze({
  package: 'flexiwan-agent',
  device_release: '6.6.7',
  component_version: '6.6.7-1',
  architecture: 'amd64',
  sha256: '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e',
  signing_fingerprint: '9C855899E18B3020823AFDF1B0664CC7C45B00BD'
});

function parseCandidate (stdout) {
  const candidate = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout));
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Invalid candidate structure');
  }

  const allowed = new Set([...Object.keys(expected), 'filename', 'debUrl']);
  if (!Object.keys(candidate).every(key => allowed.has(key))) {
    throw new Error('Invalid candidate structure');
  }

  for (const [field, value] of Object.entries(expected)) {
    if (candidate[field] !== value) {
      throw new Error(`Unexpected candidate ${field}`);
    }
  }

  const { filename, debUrl } = candidate;
  if (typeof filename !== 'string' || !filename.endsWith('.deb') ||
      filename.split('/').some(part => !part || /[^A-Za-z0-9_+~.-]/.test(part) ||
        part === '.' || part === '..')) {
    throw new Error('Invalid candidate filename');
  }

  const expectedDebUrl = `${REPOSITORY}/${filename}`;
  if (debUrl !== undefined && debUrl !== expectedDebUrl) {
    throw new Error('Invalid candidate debUrl');
  }

  return {
    ...expected,
    filename,
    debUrl: expectedDebUrl
  };
}

// Paths must come from trusted caller configuration, including the independent keyring.
async function verifyCandidate ({
  verifierPath,
  keyringPath,
  pythonPath,
  timeoutMs = 90_000,
  maxOutputBytes = 16_384
} = {}) {
  for (const path of [verifierPath, keyringPath, pythonPath]) {
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
      throw new Error('Absolute verifier, keyring and Python paths are required');
    }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new Error('Invalid verifier limits');
  }

  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath, ['-I', verifierPath, '--keyring', keyringPath], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdout = [];
    let outputBytes = 0;
    let finished = false;

    function finish (error, candidate) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(candidate);
    }

    function abort (error) {
      if (finished) return;
      finish(error);
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    }

    function collect (chunk, keep) {
      if (finished) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        abort(new Error('Component verifier exceeded its output limit'));
      } else if (keep) {
        stdout.push(chunk);
      }
    }

    const timer = setTimeout(() => abort(new Error('Component verifier timed out')), timeoutMs);
    child.stdout.on('data', chunk => collect(chunk, true));
    child.stderr.on('data', chunk => collect(chunk, false));
    child.stdout.on('error', abort);
    child.stderr.on('error', abort);
    child.on('error', error => finish(error));
    child.once('close', (code, signal) => {
      if (finished) return;
      if (code !== 0 || signal) {
        finish(new Error('Component verifier exited unsuccessfully'));
        return;
      }
      try {
        finish(null, parseCandidate(Buffer.concat(stdout)));
      } catch (error) {
        finish(new Error(`Invalid component verifier output: ${error.message}`));
      }
    });
  });
}

module.exports = { verifyCandidate };

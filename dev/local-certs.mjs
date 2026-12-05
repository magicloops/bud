#!/usr/bin/env node
// Local TLS certificate shared by `pnpm dev:https` (the service and Vite serve
// it directly) and `pnpm dev:ngrok` (Caddy serves it). mkcert signs it with a
// root installed in the system trust store, which browsers, Node (through
// NODE_EXTRA_CA_CERTS) and the daemon (native roots) accept.

import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CERT_DIR = resolve(root, '.certs');
export const CERT_FILE = resolve(CERT_DIR, 'bud-local.pem');
export const KEY_FILE = resolve(CERT_DIR, 'bud-local-key.pem');

/** Previews: `*.bud-proxy.localhost` in dev:https, `*.bud-show.test` (dnsmasq) behind Caddy. */
export const CERT_DNS_NAMES = ['localhost', 'bud-proxy.localhost', '*.bud-proxy.localhost', 'bud-show.test', '*.bud-show.test'];
const CERT_IP_NAMES = ['127.0.0.1', '::1'];

export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
  }
}

export function runCapture(command, args, { cwd = root, env = process.env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new UserError(`${[command, ...args].join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); rejectRun(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolveRun({ stdout, stderr });
      else rejectRun(new UserError(`${[command, ...args].join(' ')} failed: ${stderr.trim() || stdout.trim() || `exit ${code ?? signal}`}`));
    });
  });
}

export function runInherited(command, args, { cwd = root, env = process.env } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
    child.on('error', rejectRun);
    child.on('close', (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new UserError(`${[command, ...args].join(' ')} failed with ${code ?? signal}`));
    });
  });
}

export async function commandMustExist(command, args, installHint) {
  try {
    await runCapture(command, args);
  } catch {
    throw new UserError(`Required command not available: ${command}.${installHint ? ` ${installHint}` : ''}`);
  }
}

/** The mkcert root, for NODE_EXTRA_CA_CERTS. */
export async function resolveRootCaPath(setupCommand = 'pnpm dev:https:setup') {
  let caRoot;
  try {
    caRoot = (await runCapture('mkcert', ['-CAROOT'])).stdout.trim();
  } catch {
    throw new UserError('Required command not available: mkcert. Install it with: brew install mkcert');
  }
  const rootCaPath = resolve(caRoot, 'rootCA.pem');
  if (!caRoot || !existsSync(rootCaPath)) throw new UserError(`mkcert root CA not found. Run: ${setupCommand}`);
  return rootCaPath;
}

/** Names the certificate lacks (all of them when it is missing or unreadable). */
export function missingCertificateNames(certFile = CERT_FILE) {
  if (!existsSync(certFile)) return CERT_DNS_NAMES;
  let subjectAltName;
  try {
    subjectAltName = new X509Certificate(readFileSync(certFile)).subjectAltName ?? '';
  } catch {
    return CERT_DNS_NAMES;
  }
  const present = new Set(subjectAltName.split(',').map(entry => entry.trim()));
  return CERT_DNS_NAMES.filter(name => !present.has(`DNS:${name}`));
}

export function ensureCertFiles(setupCommand = 'pnpm dev:https:setup') {
  const missing = [CERT_FILE, KEY_FILE].filter(file => !existsSync(file));
  if (missing.length > 0) {
    throw new UserError(`Missing local TLS file(s):\n${missing.map(file => `  - ${file}`).join('\n')}\nRun: ${setupCommand}`);
  }
  const names = missingCertificateNames();
  if (names.length > 0) {
    throw new UserError(`Local TLS certificate is missing: ${names.join(', ')}\nRun: ${setupCommand} -- --force`);
  }
  return { certFile: CERT_FILE, keyFile: KEY_FILE };
}

/** Installs the mkcert root (may ask for the macOS password) and writes the certificate if needed. */
export async function setupCertificate({ force = false, log = console.log } = {}) {
  await commandMustExist('mkcert', ['-help'], 'Install it with: brew install mkcert');
  log('Installing or validating the mkcert local root. This may prompt for your macOS password.');
  await runInherited('mkcert', ['-install']);
  mkdirSync(CERT_DIR, { recursive: true });
  const present = existsSync(CERT_FILE) && existsSync(KEY_FILE);
  const missing = present ? missingCertificateNames() : CERT_DNS_NAMES;
  if (present && missing.length === 0 && !force) {
    log(`Certificate already covers every local name: ${CERT_FILE}`);
  } else {
    log(present && missing.length > 0 ? `Regenerating the certificate; it lacks ${missing.join(', ')}.` : 'Generating the local certificate.');
    await runInherited('mkcert', ['-cert-file', CERT_FILE, '-key-file', KEY_FILE, ...CERT_DNS_NAMES, ...CERT_IP_NAMES]);
  }
  const rootCaPath = await resolveRootCaPath();
  log(`mkcert root: ${rootCaPath}`);
  log(`Certificate: ${CERT_FILE}`);
  log(`Key:         ${KEY_FILE}`);
  return { rootCaPath, certFile: CERT_FILE, keyFile: KEY_FILE };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const command = process.argv[2];
  const run = command === 'setup'
    ? setupCertificate({ force: process.argv.includes('--force'), log: message => console.log(`[dev:https] ${message}`) })
    : Promise.reject(new UserError('Usage: node dev/local-certs.mjs setup [--force]'));
  run.catch(error => {
    console.error(error instanceof UserError ? `[dev:https] ${error.message}` : error);
    process.exitCode = 1;
  });
}

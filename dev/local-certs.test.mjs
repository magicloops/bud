import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CERT_DNS_NAMES, missingCertificateNames } from './local-certs.mjs';

function makeCertificate(t, names) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bud-cert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const certFile = path.join(dir, 'cert.pem');
  const result = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', path.join(dir, 'key.pem'), '-out', certFile,
    '-addext', `subjectAltName=${names.map(name => `DNS:${name}`).join(',')}`], { stdio: 'ignore' });
  if (result.error || result.status !== 0) return null;
  return certFile;
}

test('a certificate from the old Caddy setup still covers every name', t => {
  // The names `dev:https:setup` wrote before the profiles were split.
  const certFile = makeCertificate(t, ['localhost', 'bud-show.test', '*.bud-show.test', 'bud-proxy.localhost', '*.bud-proxy.localhost']);
  if (!certFile) return t.skip('openssl is not available');
  assert.deepEqual(missingCertificateNames(certFile), []);
});

test('missing names are listed, and *.example does not count as example', t => {
  const certFile = makeCertificate(t, ['localhost', '*.bud-show.test']);
  if (!certFile) return t.skip('openssl is not available');
  assert.deepEqual(missingCertificateNames(certFile), ['bud-proxy.localhost', '*.bud-proxy.localhost', 'bud-show.test']);
});

test('a missing or unreadable certificate lacks every name', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bud-cert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(missingCertificateNames(path.join(dir, 'absent.pem')), CERT_DNS_NAMES);
  writeFileSync(path.join(dir, 'bad.pem'), 'not a certificate');
  assert.deepEqual(missingCertificateNames(path.join(dir, 'bad.pem')), CERT_DNS_NAMES);
});

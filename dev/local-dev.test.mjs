import test from 'node:test';
import assert from 'node:assert/strict';
import { HTTPS_SERVICE_ORIGIN, previewTunnelPlan, profileEnvironment } from './local-dev.mjs';

const tls = { certFile: '/certs/bud-local.pem', keyFile: '/certs/bud-local-key.pem', rootCaPath: '/ca/rootCA.pem' };

test('local profiles override stale origin, audience and browser transport settings', () => {
  for (const [profile, origin, api] of [
    ['http', 'http://localhost:5173', 'http://localhost:3000'],
    ['https', 'https://localhost:3443', HTTPS_SERVICE_ORIGIN],
  ]) {
    const result = profileEnvironment(profile, {
      APP_BASE_URL: 'https://old.ngrok.app', BETTER_AUTH_URL: 'https://old.ngrok.app',
      BUD_DEV_HTTPS_ORIGIN: 'https://old.ngrok.app', API_AUDIENCE: 'old', VITE_API_BASE_URL: 'old',
      DATABASE_URL: 'unchanged',
    }, tls);
    assert.equal(result.APP_BASE_URL, origin);
    assert.equal(result.BETTER_AUTH_URL, origin);
    assert.equal(result.BUD_DEV_HTTPS_ORIGIN, origin);
    assert.equal(result.API_AUDIENCE, `${origin}/api`);
    assert.equal(result.VITE_API_BASE_URL, api);
    assert.equal(result.DATABASE_URL, 'unchanged');
    assert.ok(result.BETTER_AUTH_TRUSTED_ORIGINS.split(',').includes(origin));
  }
});

test('https serves the service and Vite over the local certificate, with previews on bud-proxy.localhost', () => {
  const result = profileEnvironment('https', { BUD_DEV_PROXY_BASE_DOMAIN: 'bud.systems' }, tls);
  assert.equal(result.HTTPS_CERT_FILE, tls.certFile);
  assert.equal(result.HTTPS_KEY_FILE, tls.keyFile);
  assert.equal(result.BUD_DEV_TLS_CERT_FILE, tls.certFile);
  assert.equal(result.BUD_DEV_TLS_KEY_FILE, tls.keyFile);
  assert.equal(result.NODE_EXTRA_CA_CERTS, tls.rootCaPath);
  assert.equal(result.VITE_API_PROXY_TARGET, 'https://localhost:3000');
  assert.equal(result.PROXY_BASE_DOMAIN, 'bud-proxy.localhost');
  assert.equal(result.PROXY_PUBLIC_SCHEME, 'https');
  assert.equal(result.PROXY_PUBLIC_PORT, '3000');
  assert.equal(result.PROXY_VIEWER_COOKIE_NAME, '__Host-bud_proxy_viewer');
  assert.throws(() => profileEnvironment('https', {}), /certificate/);
  for (const profile of ['http', 'ngrok']) {
    const other = profileEnvironment(profile, { BUD_DEV_NGROK_URL: 'https://example.ngrok.app' });
    assert.equal(other.HTTPS_CERT_FILE, undefined);
    assert.equal(other.BUD_DEV_TLS_CERT_FILE, undefined);
  }
});

test('ngrok uses only its named URL setting and preserves independent preview settings', () => {
  const result = profileEnvironment('ngrok', {
    BUD_DEV_NGROK_URL: 'https://example.ngrok.app/', BUD_DEV_HTTPS_ORIGIN: 'https://wrong.ngrok.app',
    BUD_DEV_PROXY_BASE_DOMAIN: 'bud.systems', BUD_DEV_PROXY_PUBLIC_PORT: '',
  });
  assert.equal(result.APP_BASE_URL, 'https://example.ngrok.app');
  assert.equal(result.BUD_DEV_PROXY_BASE_DOMAIN, 'bud.systems');
  assert.equal(result.BUD_DEV_PROXY_PUBLIC_PORT, '');
  assert.equal(result.VITE_API_BASE_URL, '');
  assert.deepEqual(result.BETTER_AUTH_TRUSTED_ORIGINS.split(','), [
    'https://example.ngrok.app', 'https://localhost:3443',
    'http://localhost:5173', 'http://localhost:3000',
  ]);
  assert.equal(result.BETTER_AUTH_URL, 'https://example.ngrok.app');
  assert.equal(result.API_AUDIENCE, 'https://example.ngrok.app/api');
});

test('invalid profiles and non-origin ngrok URLs fail before spawning anything', () => {
  assert.throws(() => profileEnvironment('other', {}));
  for (const url of [undefined, 'http://example.com', 'https://example.com/path', 'https://user:password@example.com', 'https://example.com/?token=x']) {
    assert.throws(() => profileEnvironment('ngrok', { BUD_DEV_NGROK_URL: url }));
  }
});

test('the preview tunnel starts only for a public preview domain with a config and no tunnel running', () => {
  const env = { BUD_DEV_PROXY_BASE_DOMAIN: 'bud.systems', BUD_DEV_CLOUDFLARED_CONFIG: '/tmp/preview.yml' };
  const present = { configExists: () => true, running: false };
  assert.deepEqual(previewTunnelPlan('ngrok', env, present), { action: 'start', config: '/tmp/preview.yml' });
  assert.equal(previewTunnelPlan('https', env, present), null);
  assert.equal(previewTunnelPlan('ngrok', env, { configExists: () => true, running: true }).action, 'reuse');
  assert.equal(previewTunnelPlan('ngrok', env, { configExists: () => false, running: false }).action, 'missing');
  assert.equal(previewTunnelPlan('ngrok', {}, present), null);
  assert.equal(previewTunnelPlan('http', env, present), null);
  assert.match(previewTunnelPlan('ngrok', { BUD_DEV_PROXY_BASE_DOMAIN: 'bud.systems' }, present).config, /\.cloudflared\/bud-local-preview\.yml$/);
});

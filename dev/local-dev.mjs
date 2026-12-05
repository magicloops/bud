#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureCertFiles, resolveRootCaPath } from './local-certs.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function developmentTrustedOrigins(appOrigin) {
  return [...new Set([appOrigin, 'https://localhost:3443', 'http://localhost:5173', 'http://localhost:3000'])].join(',');
}

/** The service's own TLS address in the https profile: HTTP/2 for the browser, wss:// for the daemon. */
export const HTTPS_SERVICE_ORIGIN = 'https://localhost:3000';

/**
 * `tls` ({ certFile, keyFile, rootCaPath }) is required for https, where the
 * service serves HTTP/2 itself on :3000 and Vite serves the app on :3443.
 */
export function profileEnvironment(profile, env, tls) {
  if (!['http', 'https', 'ngrok'].includes(profile)) throw new Error('Choose http, https or ngrok.');
  if (profile === 'https' && !tls) throw new Error('The https profile needs the local certificate.');
  const origin = profile === 'http' ? 'http://localhost:5173'
    : profile === 'https' ? 'https://localhost:3443' : env.BUD_DEV_NGROK_URL;
  if (!origin) throw new Error('Set BUD_DEV_NGROK_URL in dev/.env.local or your shell.');
  const url = new URL(origin);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (profile === 'ngrok' && url.protocol !== 'https:')) throw new Error('Ngrok URL must be an HTTPS origin without credentials, path or query.');
  const appOrigin = url.origin;
  return {
    ...env,
    BUD_DEV_HTTPS_ORIGIN: appOrigin,
    APP_BASE_URL: appOrigin,
    BETTER_AUTH_URL: appOrigin,
    API_AUDIENCE: `${appOrigin}/api`,
    BETTER_AUTH_TRUSTED_ORIGINS: developmentTrustedOrigins(appOrigin),
    HOST: '127.0.0.1', PORT: '3000',
    VITE_API_BASE_URL: profile === 'http' ? 'http://localhost:3000' : profile === 'https' ? HTTPS_SERVICE_ORIGIN : '',
    VITE_API_PROXY_TARGET: profile === 'https' ? HTTPS_SERVICE_ORIGIN : 'http://localhost:3000',
    ...(profile === 'https' ? {
      HTTPS_CERT_FILE: tls.certFile, HTTPS_KEY_FILE: tls.keyFile,
      BUD_DEV_TLS_CERT_FILE: tls.certFile, BUD_DEV_TLS_KEY_FILE: tls.keyFile,
      // The service fetches its own JWKS and Vite proxies to :3000, both over mkcert TLS.
      NODE_EXTRA_CA_CERTS: tls.rootCaPath,
      // Previews reach the service directly; Chrome resolves *.localhost without DNS setup.
      PROXY_BASE_DOMAIN: 'bud-proxy.localhost', PROXY_PUBLIC_SCHEME: 'https',
      PROXY_PUBLIC_PORT: '3000', PROXY_VIEWER_COOKIE_NAME: '__Host-bud_proxy_viewer',
    } : {}),
    ...(profile === 'http' ? {
      PROXY_BASE_DOMAIN: env.BUD_DEV_PROXY_BASE_DOMAIN || 'bud-proxy.localhost',
      PROXY_PUBLIC_SCHEME: env.BUD_DEV_PROXY_BASE_DOMAIN ? 'https' : 'http',
      PROXY_PUBLIC_PORT: env.BUD_DEV_PROXY_PUBLIC_PORT ?? (env.BUD_DEV_PROXY_BASE_DOMAIN ? '' : '3000'),
      PROXY_VIEWER_COOKIE_NAME: env.BUD_DEV_PROXY_BASE_DOMAIN ? '__Host-bud_proxy_viewer' : 'bud_proxy_viewer',
    } : {}),
  };
}

/**
 * Previews on a public domain (BUD_DEV_PROXY_BASE_DOMAIN) reach the service
 * through a Cloudflare tunnel, which nothing else starts. Decides whether the
 * launcher starts it: `start`, `reuse` one already running, `missing` when
 * there is no tunnel config to run, or null when previews are local.
 */
export function previewTunnelPlan(profile, env, { configExists, running }) {
  // The tunnel forwards to plain http://127.0.0.1:3000, which only the ngrok stack serves.
  if (profile !== 'ngrok' || !env.BUD_DEV_PROXY_BASE_DOMAIN) return null;
  const config = env.BUD_DEV_CLOUDFLARED_CONFIG || resolve(homedir(), '.cloudflared/bud-local-preview.yml');
  if (running) return { action: 'reuse', config };
  return { action: configExists(config) ? 'start' : 'missing', config };
}

function cloudflaredTunnelRunning() {
  try {
    return execFileSync('pgrep', ['-f', 'cloudflared.* tunnel '], { encoding: 'utf8' }).trim().length > 0;
  } catch {
    return false; // pgrep exits 1 when nothing matches.
  }
}

async function portBusy(port) {
  return new Promise(resolveBusy => {
    const socket = net.connect({ host: 'localhost', port });
    socket.setTimeout(500);
    const finish = value => { socket.destroy(); resolveBusy(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

async function existingTunnel(origin) {
  try {
    const response = await fetch('http://127.0.0.1:4040/api/tunnels', { signal: AbortSignal.timeout(1000) });
    if (!response.ok) throw new Error('Ngrok inspector unavailable');
    const data = await response.json();
    const match = data.tunnels?.find(tunnel => tunnel.public_url === origin);
    if (!match) throw new Error('Ngrok is running with another URL. Stop it or update BUD_DEV_NGROK_URL.');
    const target = new URL(match.config.addr);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || target.port !== '3443' || target.protocol !== 'https:') {
      throw new Error('Existing ngrok tunnel must forward to https://localhost:3443.');
    }
    return true;
  } catch (error) {
    if (error instanceof TypeError || error.name === 'TimeoutError') return false;
    throw error;
  }
}

async function main() {
  const config = resolve(root, 'dev/.env.local');
  if (existsSync(config)) process.loadEnvFile(config);
  const profile = process.argv[2] ?? 'http';
  const tls = profile === 'https' ? { ...ensureCertFiles(), rootCaPath: await resolveRootCaPath() } : undefined;
  const env = profileEnvironment(profile, process.env, tls);
  if (process.argv.includes('--print-env')) {
    for (const key of ['APP_BASE_URL', 'BETTER_AUTH_URL', 'API_AUDIENCE', 'BETTER_AUTH_TRUSTED_ORIGINS', 'VITE_API_BASE_URL']) console.log(`${key}=${env[key]}`);
    return;
  }
  const ports = { http: [3000, 5173], https: [3000, 3443], ngrok: [3000, 5173, 3443] }[profile];
  for (const port of ports) {
    if (await portBusy(port)) throw new Error(`Port ${port} is occupied. Stop the current dev launcher before switching profiles.`);
  }
  const reuseNgrok = profile === 'ngrok' && await existingTunnel(env.APP_BASE_URL);
  const children = [];
  let stopping = false;
  const stop = (code) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    for (const child of children) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Already exited. */ }
    }
  };
  const launch = (command, args, cwd = root) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit', detached: true });
    children.push(child);
    child.once('error', error => { console.error(error.message); stop(1); });
    child.once('exit', code => { if (!stopping) stop(code || 1); });
  };
  process.once('SIGINT', () => stop(130));
  process.once('SIGTERM', () => stop(143));
  console.log(`[dev:${profile}] App/OAuth origin: ${env.APP_BASE_URL}`);
  if (profile === 'http' || profile === 'https') {
    launch('pnpm', ['dev'], resolve(root, 'service'));
    launch('pnpm', ['dev', '--host', 'localhost', '--port', profile === 'http' ? '5173' : '3443', '--strictPort'], resolve(root, 'web'));
    if (profile === 'https') console.log(`[dev:https] API and event streams over HTTP/2: ${HTTPS_SERVICE_ORIGIN}; daemon: wss://localhost:3000/ws`);
  } else {
    if (reuseNgrok) console.log('[dev:ngrok] Reusing existing tunnel; it will remain running on exit.');
    else launch('ngrok', ['http', 'https://localhost:3443', `--url=${env.APP_BASE_URL}`, '--host-header=localhost:3443']);
    const tunnel = previewTunnelPlan(profile, env, { configExists: existsSync, running: cloudflaredTunnelRunning() });
    if (tunnel?.action === 'start') {
      console.log(`[dev:${profile}] Starting preview tunnel for ${env.BUD_DEV_PROXY_BASE_DOMAIN} (${tunnel.config}).`);
      launch('cloudflared', ['tunnel', '--config', tunnel.config, 'run']);
    } else if (tunnel?.action === 'reuse') {
      console.log(`[dev:${profile}] Reusing the running cloudflared tunnel for previews; it will remain running on exit.`);
    } else if (tunnel?.action === 'missing') {
      console.warn(`[dev:${profile}] Previews use ${env.BUD_DEV_PROXY_BASE_DOMAIN} but ${tunnel.config} does not exist; no preview tunnel started.`);
    }
    launch(process.execPath, ['dev/local-ngrok.mjs', 'start', ...process.argv.slice(3)]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`[dev] ${error.message}`); process.exitCode = 1; });
}

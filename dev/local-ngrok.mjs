#!/usr/bin/env node
// The Caddy stack behind `pnpm dev:ngrok`: Caddy serves https://localhost:3443
// (app, API and daemon WebSocket on one origin, previews on *.bud-show.test)
// and ngrok forwards the public URL to it. The service and Vite stay plain HTTP.

import { spawn } from "node:child_process";
import dns from "node:dns/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  UserError,
  commandMustExist,
  ensureCertFiles as ensureSharedCertFiles,
  resolveRootCaPath as resolveSharedRootCaPath,
  runCapture,
  runInherited,
  setupCertificate,
} from "./local-certs.mjs";
import { developmentTrustedOrigins } from "./local-dev.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(scriptDir, "..");
const serviceDir = resolve(rootDir, "service");
const webDir = resolve(rootDir, "web");

const SERVICE_HOST = "127.0.0.1";
const SERVICE_PORT = 3000;
const WEB_HOST = "localhost";
const WEB_PORT = 5173;
const CADDY_HOST = "localhost";
const CADDY_PORT = 3443;
const SETUP_COMMAND = "pnpm dev:ngrok:setup";
const localSettings = resolve(rootDir, "dev/.env.local");
if (existsSync(localSettings)) process.loadEnvFile(localSettings); // Shell values win.
// The launcher passes BUD_DEV_HTTPS_ORIGIN; check and provision-ios use the ngrok URL.
const configuredOrigin = process.env.BUD_DEV_HTTPS_ORIGIN || process.env.BUD_DEV_NGROK_URL;
const HTTPS_ORIGIN = configuredOrigin ? new URL(configuredOrigin).origin : "";
const API_AUDIENCE = `${HTTPS_ORIGIN}/api`;
const AUTH_ISSUER = `${HTTPS_ORIGIN}/api/auth`;
const JWKS_URL = `${AUTH_ISSUER}/jwks`;
const PROXY_BASE_DOMAIN = "bud-show.test";
const PUBLIC_PROXY_BASE_DOMAIN = process.env.BUD_DEV_PROXY_BASE_DOMAIN ?? PROXY_BASE_DOMAIN;
const PUBLIC_PROXY_PORT = process.env.BUD_DEV_PROXY_PUBLIC_PORT ?? "3443";
const PROXY_DNS_TEST_HOST = `smoke.${PROXY_BASE_DOMAIN}`;
const PROXY_DNS_WILDCARD_TEST_HOST = `wildcard-${process.pid}.${PROXY_BASE_DOMAIN}`;
const PROXY_DNS_EXPECTED_ADDRESS = "127.0.0.1";
const CADDYFILE = resolve(rootDir, "dev/caddy/Caddyfile.https-local");
const SHUTDOWN_TIMEOUT_MS = 5_000;
const TRACE_SERVICE_WARNINGS_FLAG = "--trace-service-warnings";
const TRACE_WARNINGS_NODE_OPTION = "--trace-warnings";

function log(message = "") {
  console.log(`[dev:ngrok] ${message}`);
}

function requireOrigin() {
  if (!HTTPS_ORIGIN) {
    throw new UserError("Set BUD_DEV_NGROK_URL in dev/.env.local or your shell.");
  }
}

function printHelp() {
  console.log(`Usage: node dev/local-ngrok.mjs <command>

Commands:
  setup          Install/validate mkcert root, generate .certs files, check Caddy and DNS
  start          Start service, web, and Caddy on https://localhost:3443 (pnpm dev:ngrok adds ngrok)
  check          Check the running stack through the ngrok URL
  provision-ios  Run local iOS OAuth provisioning for the ngrok URL
  print-env      Print the derived environment

Options:
  --trace-service-warnings  Add NODE_OPTIONS=--trace-warnings to the service process

Settings (dev/.env.local or the launching shell):
  BUD_DEV_NGROK_URL           Public app origin, the ngrok HTTPS URL
  BUD_DEV_PROXY_BASE_DOMAIN   Public preview domain, e.g. bud.systems
  BUD_DEV_PROXY_PUBLIC_PORT   Public preview port; set empty for HTTPS port 443

Repo scripts:
  pnpm dev:ngrok:setup
  pnpm dev:ngrok
  pnpm dev:ngrok:check
  pnpm dev:ngrok:provision-ios`);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function cliOptions() {
  return {
    traceServiceWarnings: process.argv.includes(TRACE_SERVICE_WARNINGS_FLAG),
  };
}

function dnsmasqRunbook() {
  return `Configure local wildcard DNS for ${PROXY_BASE_DOMAIN}:

  brew install dnsmasq
  mkdir -p "$(brew --prefix)/etc/dnsmasq.d"
  printf 'port=53\\nlisten-address=127.0.0.1\\naddress=/${PROXY_BASE_DOMAIN}/${PROXY_DNS_EXPECTED_ADDRESS}\\n' > "$(brew --prefix)/etc/dnsmasq.d/${PROXY_BASE_DOMAIN}.conf"
  grep -q 'dnsmasq.d' "$(brew --prefix)/etc/dnsmasq.conf" 2>/dev/null || printf 'conf-dir=$(brew --prefix)/etc/dnsmasq.d/,*.conf\\n' >> "$(brew --prefix)/etc/dnsmasq.conf"
  sudo mkdir -p /etc/resolver
  printf 'nameserver 127.0.0.1\\n' | sudo tee /etc/resolver/test
  sudo brew services restart dnsmasq

macOS note: keep this scoped resolver path on port 53. If 127.0.0.1:53
is unavailable, use a loopback alias on port 53 and put that address in
/etc/resolver/test; do not point /etc/resolver/test at a non-53 dnsmasq port.

Then verify:

  dscacheutil -q host -a name ${PROXY_DNS_TEST_HOST}`;
}

async function assertLocalHttpsDnsConfigured() {
  try {
    await dns.lookup("localhost", { all: true });
  } catch (err) {
    throw new UserError(`localhost did not resolve through the system resolver: ${err.message}`);
  }

  for (const host of [PROXY_DNS_TEST_HOST, PROXY_DNS_WILDCARD_TEST_HOST]) {
    let addresses;
    try {
      addresses = await dns.lookup(host, { all: true, family: 4 });
    } catch (err) {
      throw new UserError(
        `${host} did not resolve to ${PROXY_DNS_EXPECTED_ADDRESS}.\n\n${dnsmasqRunbook()}`,
      );
    }

    const resolvedAddresses = addresses.map((entry) => entry.address);
    if (!resolvedAddresses.includes(PROXY_DNS_EXPECTED_ADDRESS)) {
      throw new UserError(
        `${host} resolved to ${resolvedAddresses.join(", ") || "(no addresses)"}, expected ${PROXY_DNS_EXPECTED_ADDRESS}.\n\n${dnsmasqRunbook()}`,
      );
    }
  }
}

function resolveRootCaPath() {
  return resolveSharedRootCaPath(SETUP_COMMAND);
}

function ensureCertFiles() {
  return ensureSharedCertFiles(SETUP_COMMAND);
}

function withNodeOption(env, option) {
  const existing = env.NODE_OPTIONS?.trim() ?? "";
  const options = existing.length > 0 ? existing.split(/\s+/) : [];
  if (options.includes(option)) {
    return env;
  }

  return {
    ...env,
    NODE_OPTIONS: [...options, option].join(" "),
  };
}

function buildServiceEnv(rootCaPath, options = {}) {
  const env = {
    ...process.env,
    HOST: SERVICE_HOST,
    PORT: String(SERVICE_PORT),
    APP_BASE_URL: HTTPS_ORIGIN,
    BETTER_AUTH_URL: HTTPS_ORIGIN,
    API_AUDIENCE,
    BETTER_AUTH_TRUSTED_ORIGINS: developmentTrustedOrigins(HTTPS_ORIGIN),
    OAUTH_TRUSTED_CLIENT_IDS: "bud-ios-dev-local",
    PROXY_PUBLIC_SCHEME: "https",
    PROXY_BASE_DOMAIN: PUBLIC_PROXY_BASE_DOMAIN,
    PROXY_PUBLIC_PORT: PUBLIC_PROXY_PORT,
    PROXY_VIEWER_COOKIE_NAME: "__Host-bud_proxy_viewer",
    NODE_EXTRA_CA_CERTS: rootCaPath,
  };

  return options.traceServiceWarnings
    ? withNodeOption(env, TRACE_WARNINGS_NODE_OPTION)
    : env;
}

function buildWebEnv(rootCaPath) {
  return {
    ...process.env,
    NODE_EXTRA_CA_CERTS: rootCaPath,
    VITE_API_BASE_URL: "",
    VITE_API_PROXY_TARGET: `http://${SERVICE_HOST}:${SERVICE_PORT}`,
  };
}

function buildCaddyEnv() {
  return {
    ...process.env,
  };
}

function printDerivedEnv(rootCaPath, options = {}) {
  console.log(`NODE_EXTRA_CA_CERTS=${rootCaPath}`);
  if (options.traceServiceWarnings) {
    const serviceEnv = buildServiceEnv(rootCaPath, options);
    console.log(`NODE_OPTIONS=${serviceEnv.NODE_OPTIONS}`);
  }
  console.log(`APP_BASE_URL=${HTTPS_ORIGIN}`);
  console.log(`BETTER_AUTH_URL=${HTTPS_ORIGIN}`);
  console.log(`API_AUDIENCE=${API_AUDIENCE}`);
  console.log(`BETTER_AUTH_TRUSTED_ORIGINS=${developmentTrustedOrigins(HTTPS_ORIGIN)}`);
  console.log("OAUTH_TRUSTED_CLIENT_IDS=bud-ios-dev-local");
  console.log("PROXY_PUBLIC_SCHEME=https");
  console.log(`PROXY_BASE_DOMAIN=${PUBLIC_PROXY_BASE_DOMAIN}`);
  console.log(`PROXY_PUBLIC_PORT=${PUBLIC_PROXY_PORT}`);
  console.log("PROXY_VIEWER_COOKIE_NAME=__Host-bud_proxy_viewer");
  console.log("VITE_API_BASE_URL=");
  console.log(`VITE_API_PROXY_TARGET=http://${SERVICE_HOST}:${SERVICE_PORT}`);
}

async function setup() {
  await commandMustExist("caddy", ["version"], "Install it with: brew install caddy");
  await setupCertificate({ force: process.argv.includes("--force"), log });
  await assertLocalHttpsDnsConfigured();
  log(`Proxy endpoint base domain: ${PROXY_BASE_DOMAIN}`);
  log(`Wildcard DNS resolves ${PROXY_DNS_TEST_HOST} and ${PROXY_DNS_WILDCARD_TEST_HOST} to ${PROXY_DNS_EXPECTED_ADDRESS}`);
}

function waitForTcp(host, port, label, timeoutMs = 60_000) {
  const startedAt = Date.now();

  return new Promise((resolveWait, rejectWait) => {
    const attempt = () => {
      const socket = net.createConnection({ host, port });
      socket.once("connect", () => {
        socket.destroy();
        resolveWait();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - startedAt >= timeoutMs) {
          rejectWait(new UserError(`${label} did not become reachable at ${host}:${port}`));
          return;
        }
        setTimeout(attempt, 250);
      });
    };

    attempt();
  });
}

function prefixStream(name, stream, write) {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      write(`[${name}] ${line}\n`);
    }
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      write(`[${name}] ${buffer}\n`);
      buffer = "";
    }
  });
}

function spawnManagedChild(children, name, command, args, options) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const childInfo = { name, child };
  children.push(childInfo);

  prefixStream(name, child.stdout, (line) => process.stdout.write(line));
  prefixStream(name, child.stderr, (line) => process.stderr.write(line));

  return childInfo;
}

async function stopChildren(children) {
  const liveChildren = children.filter(({ child }) => child.exitCode === null && child.signalCode === null);
  if (liveChildren.length === 0) {
    return;
  }

  for (const { child } of liveChildren) {
    child.kill("SIGTERM");
  }

  await Promise.race([
    Promise.all(liveChildren.map(({ child }) => new Promise((resolveExit) => child.once("exit", resolveExit)))),
    sleep(SHUTDOWN_TIMEOUT_MS),
  ]);

  for (const { child } of liveChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
}

async function runHttpsProbe(rootCaPath) {
  const probeScript = `
const expected = {
  origin: ${JSON.stringify(HTTPS_ORIGIN)},
  resource: ${JSON.stringify(API_AUDIENCE)},
  issuer: ${JSON.stringify(AUTH_ISSUER)},
  jwksUrl: ${JSON.stringify(JWKS_URL)}
};

async function json(label, url) {
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(label + " " + url + " -> HTTP " + response.status + " " + body.slice(0, 400));
  }
  return response.json();
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

const protectedResource = await json("protected-resource metadata", expected.origin + "/.well-known/oauth-protected-resource/api");
assert(protectedResource.resource === expected.resource, "protected-resource metadata resource mismatch: " + JSON.stringify(protectedResource.resource));
if (Array.isArray(protectedResource.authorization_servers)) {
  assert(protectedResource.authorization_servers.includes(expected.issuer), "protected-resource metadata does not include issuer authorization server");
}

const oidc = await json("openid metadata", expected.origin + "/api/auth/.well-known/openid-configuration");
assert(oidc.issuer === expected.issuer, "openid metadata issuer mismatch: " + JSON.stringify(oidc.issuer));
if (oidc.jwks_uri) {
  assert(oidc.jwks_uri === expected.jwksUrl, "openid metadata jwks_uri mismatch: " + JSON.stringify(oidc.jwks_uri));
}

const jwks = await json("JWKS", expected.jwksUrl);
assert(Array.isArray(jwks.keys) && jwks.keys.length > 0, "JWKS has no keys");

console.log(JSON.stringify({
  resource: protectedResource.resource,
  issuer: oidc.issuer,
  jwks_keys: jwks.keys.length
}));
`;

  const { stdout } = await runCapture(process.execPath, ["--input-type=module", "-e", probeScript], {
    cwd: rootDir,
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: rootCaPath,
    },
    timeoutMs: 20_000,
  });
  return stdout.trim();
}

async function checkRunningProfile() {
  requireOrigin();
  const rootCaPath = await resolveRootCaPath();
  ensureCertFiles();
  await assertLocalHttpsDnsConfigured();

  try {
    await waitForTcp(SERVICE_HOST, SERVICE_PORT, "service", 2_000);
    await waitForTcp(WEB_HOST, WEB_PORT, "web", 2_000);
    await waitForTcp(CADDY_HOST, CADDY_PORT, "Caddy HTTPS", 2_000);
  } catch (err) {
    throw new UserError(`${err.message}\nThe ngrok stack is not running. Start it with: pnpm dev:ngrok`);
  }

  const result = await runHttpsProbe(rootCaPath);
  log(`HTTPS OAuth/JWKS check passed: ${result}`);
}

async function start() {
  requireOrigin();
  await commandMustExist("pnpm", ["--version"], "Install pnpm before running repo scripts.");
  await commandMustExist("caddy", ["version"], "Install it with: brew install caddy");
  const rootCaPath = await resolveRootCaPath();
  const options = cliOptions();
  ensureCertFiles();
  await assertLocalHttpsDnsConfigured();

  const children = [];
  let stopping = false;

  const shutdown = async (code) => {
    if (stopping) {
      return;
    }
    stopping = true;
    log("Stopping the ngrok stack.");
    await stopChildren(children);
    process.exitCode = code;
  };

  const fatalExit = new Promise((_, rejectFatal) => {
    const onExit = (name, code, signal) => {
      if (stopping) {
        return;
      }
      rejectFatal(new UserError(`${name} exited unexpectedly with ${code ?? signal}`));
    };

    spawnManagedChild(children, "service", "pnpm", ["dev"], {
      cwd: serviceDir,
      env: buildServiceEnv(rootCaPath, options),
    }).child.once("exit", (code, signal) => onExit("service", code, signal));

    spawnManagedChild(children, "web", "pnpm", ["dev"], {
      cwd: webDir,
      env: buildWebEnv(rootCaPath),
    }).child.once("exit", (code, signal) => onExit("web", code, signal));

    spawnManagedChild(children, "caddy", "caddy", [
      "run",
      "--config",
      CADDYFILE,
      "--adapter",
      "caddyfile",
    ], {
      cwd: rootDir,
      env: buildCaddyEnv(),
    }).child.once("exit", (code, signal) => onExit("caddy", code, signal));
  });

  process.once("SIGINT", () => {
    void shutdown(130);
  });
  process.once("SIGTERM", () => {
    void shutdown(143);
  });

  try {
    await Promise.race([
      (async () => {
        await waitForTcp(SERVICE_HOST, SERVICE_PORT, "service");
        await waitForTcp(WEB_HOST, WEB_PORT, "web");
        await waitForTcp(CADDY_HOST, CADDY_PORT, "Caddy HTTPS");
        const result = await runHttpsProbe(rootCaPath);
        log(`HTTPS OAuth/JWKS check passed: ${result}`);
        log(`Ready: ${HTTPS_ORIGIN}`);
      })(),
      fatalExit,
    ]);

    await fatalExit;
  } catch (err) {
    if (!stopping) {
      console.error(`[dev:ngrok] ${err.message}`);
      await shutdown(1);
    }
  }
}

async function provisionIos() {
  requireOrigin();
  await commandMustExist("pnpm", ["--version"], "Install pnpm before running repo scripts.");
  const rootCaPath = await resolveRootCaPath();
  log(`Running local iOS OAuth provisioning for ${HTTPS_ORIGIN}.`);
  await runInherited("pnpm", ["--dir", "service", "oauth:provision:ios-local"], {
    cwd: rootDir,
    env: buildServiceEnv(rootCaPath),
  });
}

async function main() {
  const command = process.argv[2];

  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }

  if (command === "setup") {
    await setup();
    return;
  }
  if (command === "start") {
    await start();
    return;
  }
  if (command === "check") {
    await checkRunningProfile();
    return;
  }
  if (command === "provision-ios") {
    await provisionIos();
    return;
  }
  if (command === "print-env") {
    requireOrigin();
    const rootCaPath = await resolveRootCaPath();
    printDerivedEnv(rootCaPath, cliOptions());
    return;
  }

  throw new UserError(`Unknown command: ${command}`);
}

main().catch((err) => {
  if (err instanceof UserError) {
    console.error(`[dev:ngrok] ${err.message}`);
    process.exitCode = 1;
    return;
  }

  console.error(err);
  process.exitCode = 1;
});

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import path from "node:path";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { WebSocket, WebSocketServer } from "ws";
import type { Viewer } from "../auth/session.js";
import { config } from "../config.js";
import { createShare, revokeShares } from "../proxy/proxied-site-share.js";
import { refreshListeners } from "../proxy/listener-watch.js";
import { registerProxiedSiteRoutes } from "../routes/proxied-sites.js";
import {
  AppReviewSchema,
  confirmAppSite,
  createViewerGrant,
  getAuthorizedProxiedSite,
  gatewayOrigin,
  serializeProxiedSite,
  type ProxiedSiteRow,
} from "../proxy/proxied-site.js";
import { appBinding } from "../proxy/listener-state.js";

// Exercise the existing, independently started HTTP fixture as a guest,
// before any certificate exists. Only this process and fixture owner opt in.
export async function smokePortShare(viewer: Viewer, site: ProxiedSiteRow, marker: string) {
  const owner = viewer.userId;
  const enabled = config.proxySharingEnabled;
  const allowed = config.proxyUnverifiedShareOwners.has(owner);
  const gateway = Fastify({ exposeHeadRoutes: false });
  try {
    config.proxySharingEnabled = true;
    config.proxyUnverifiedShareOwners.add(owner);
    await gateway.register(websocket);
    await registerProxiedSiteRoutes(gateway);
    const created = await createShare({ owner, site, body: {
      label: "Port smoke", expires_in_seconds: null, landing_path: "/hello/guest",
    } });
    assert.equal(created.share.expiresAt, null);
    const host = site.endpointHost;
    const accepted = await gateway.inject({
      method: "POST", url: "/__bud/share/accept", headers: { host, origin: gatewayOrigin(host) },
      payload: { token: created.token },
    });
    assert.equal(accepted.json().state, "accepted");
    const cookie = accepted.cookies.map((c) => c.name + "=" + c.value).join("; ");
    const visit = () => gateway.inject({ url: "/hello/guest", headers: { host, cookie } });
    const response = await visit();
    assert.equal(response.statusCode, 200);
    assert(response.body.includes(marker));
    await revokeShares({ owner, site, shareId: created.share.shareId });
    assert.equal((await visit()).statusCode, 401);
    console.log("plain HTTP guest link without expiry served the fixture and stopped on revoke");
  } finally {
    config.proxySharingEnabled = enabled;
    if (!allowed) config.proxyUnverifiedShareOwners.delete(owner);
    await gateway.close();
  }
}

async function until<T>(read: () => Promise<T | null>, label: string) {
  for (let i = 0; i < 110; i++) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Timeout waiting for " + label);
}

// Replace the plaintext fixture on its exact address with a cooperating app.
// A second certificate then replaces the first while the original socket is live.
export async function smokeVerifiedApp(tmp: string, viewer: Viewer, original: ProxiedSiteRow, webSockets = true) {
  const dir = path.join(tmp, "web-view-apps");
  await mkdir(dir);
  const certFile = path.join(tmp, "cert.pem"),
    keyFile = path.join(tmp, "key.pem");
  await writeFile(
    path.join(tmp, "app.cnf"),
    "[req]\ndistinguished_name=dn\nx509_extensions=leaf\n[dn]\n[leaf]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n",
  );
  async function credential() {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=fixture",
        "-config",
        path.join(tmp, "app.cnf"),
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "pipe" },
    );
    return { cert: await readFile(certFile), key: await readFile(keyFile) };
  }
  const first = await credential(),
    second = await credential();
  const pin = path.join(dir, `127.0.0.1-${original.targetPort}.der`);
  await writeFile(pin, new X509Certificate(first.cert).raw);
  let received = 0;
  const server = createServer(first, (_req, res) => {
    received++;
    res.end("verified");
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => {
    received++;
    socket.send("verified");
  });
  const gateway = Fastify({ exposeHeadRoutes: false });
  let socket: WebSocket | undefined;
  try {
    server.listen(original.targetPort, "127.0.0.1");
    await once(server, "listening");
    await gateway.register(websocket);
    await registerProxiedSiteRoutes(gateway);
    const address = await gateway.listen({ host: "127.0.0.1", port: 0 });
    const proposal = await until(async () => {
      const row = await getAuthorizedProxiedSite(viewer, original.proxiedSiteId);
      const identity = row && (serializeProxiedSite(row).app_identity as { proposal: unknown });
      return identity?.proposal;
    }, "registered app");
    const site = await confirmAppSite(viewer, original.proxiedSiteId, AppReviewSchema.parse(proposal));
    assert(site && site.endpointHost !== original.endpointHost);
    await refreshListeners(site.machineId);
    await until(async () => appBinding(site), "generation-bound watch");
    const grant = await createViewerGrant({ viewer, site });
    const bootstrap = new URL(grant.bootstrapUrl);
    const host = site.endpointHost;
    const exchanged = await gateway.inject({ url: bootstrap.pathname + bootstrap.search, headers: { host } });
    const cookie = exchanged.cookies.map((c) => c.name + "=" + c.value).join("; ");
    assert(cookie, "no viewer cookie: " + exchanged.statusCode);
    const request = () => gateway.inject({ url: "/marker", headers: { host, cookie } });
    const response = await request();
    assert.equal(response.body, "verified");
    if (!webSockets) {
      server.setSecureContext(second);
      assert.notEqual((await request()).statusCode, 200);
      await until(
        async () => (await getAuthorizedProxiedSite(viewer, site.proxiedSiteId))?.disableReason === "identity_changed",
        "replacement retirement",
      );
      assert.equal(received, 1);
      console.log("verified HTTP, replacement denied");
      return;
    }
    socket = new WebSocket(address.replace("http:", "ws:") + "/socket", { headers: { host, cookie } });
    const event = await Promise.race([once(socket, "message"), once(socket, "close")]);
    assert.equal(String(event[0]), "verified");
    const closed = once(socket, "close");
    server.setSecureContext(second);
    assert.notEqual((await request()).statusCode, 200);
    const secondSocket = new WebSocket(address.replace("http:", "ws:") + "/socket", { headers: { host, cookie } });
    await once(secondSocket, "close");
    await until(
      async () => (await getAuthorizedProxiedSite(viewer, site.proxiedSiteId))?.disableReason === "identity_changed",
      "replacement retirement",
    );
    await closed;
    assert.equal(received, 2, "replacement received application data");
    console.log("verified HTTP and WebSocket, replacement denied, old connection closed");
  } finally {
    socket?.terminate();
    for (const peer of sockets.clients) peer.terminate();
    sockets.close();
    server.close();
    await gateway.close();
  }
}

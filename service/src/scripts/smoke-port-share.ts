import { strict as assert } from "node:assert";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import type { Viewer } from "../auth/session.js";
import { config } from "../config.js";
import { createShare, revokeShares } from "../proxy/proxied-site-share.js";
import { registerProxiedSiteRoutes } from "../routes/proxied-sites.js";
import { gatewayOrigin, type ProxiedSiteRow } from "../proxy/proxied-site.js";

// Exercise the independently started HTTP fixture through the guest gateway.
export async function smokePortShare(viewer: Viewer, site: ProxiedSiteRow, marker: string): Promise<void> {
  const owner = viewer.userId;
  const enabled = config.proxySharingEnabled;
  const gateway = Fastify({ exposeHeadRoutes: false });
  try {
    config.proxySharingEnabled = true;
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
    await gateway.close();
  }
}

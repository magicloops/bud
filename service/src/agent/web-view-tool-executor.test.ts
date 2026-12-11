import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serializeProxiedSite } from "../proxy/proxied-site.js";
import { loopbackUrl, WEB_VIEW_NOTE } from "./web-view-tool-executor.js";

test("loopbackUrl gives the app's address on the machine for each loopback host", () => {
  assert.equal(loopbackUrl("127.0.0.1", 4173, "/"), "http://127.0.0.1:4173/");
  assert.equal(loopbackUrl("localhost", 5173, "/app?x=1"), "http://localhost:5173/app?x=1");
  assert.equal(loopbackUrl("::1", 8080, "docs"), "http://[::1]:8080/docs");
});

test("the web view note tells the agent to test at the local address, not the view URL", () => {
  assert.match(WEB_VIEW_NOTE, /401 proxy_viewer_unauthorized/);
  assert.match(WEB_VIEW_NOTE, /local_url/);
  assert.match(WEB_VIEW_NOTE, /browser_exec/);
});

test("the agent sees nothing about share links: no share fields, no share module", async () => {
  // Every web view payload is built from serializeProxiedSite (plan/web-view-sharing: no agent tool for shares).
  const site = serializeProxiedSite({
    proxiedSiteId: "site_1", machineId: "m1", operationId: null, activeStreamId: null, displayName: "App", slug: "app-1",
    endpointHost: "app-1.example", targetScheme: "http", targetHost: "localhost", targetPort: 3000, defaultPath: "/",
    accessPolicy: "private_owner", enabled: true, disabledAt: null, disabledByUserId: null, disableReason: null,
    displayMetadata: {}, auditCorrelationId: "a", expiresAt: new Date(Date.now() + 60_000), lastAccessedAt: null,
    lastRenewedAt: null, tenantId: null, createdByUserId: "owner", createdAt: new Date(), updatedAt: new Date(),
  } as never);
  assert.deepEqual(Object.keys(site).filter((key) => /share|guest|token/i.test(key)), []);
  const dir = fileURLToPath(new URL(".", import.meta.url));
  for (const file of await readdir(dir)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    assert.doesNotMatch(await readFile(join(dir, file), "utf8"), /proxied-site-share|proxied-site-shares/, file);
  }
});

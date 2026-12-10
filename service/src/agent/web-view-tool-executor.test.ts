import assert from "node:assert/strict";
import test from "node:test";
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

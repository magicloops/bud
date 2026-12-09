import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import websocketPlugin from "@fastify/websocket";
import WebSocket from "ws";
import { resolveHttpsListenerFiles } from "./config.js";
import { fillHostFromAuthority, httpsListenerOptions, webHeadersFromRequest } from "./http-listener.js";

test("the TLS files are both set or both unset", () => {
  assert.equal(resolveHttpsListenerFiles(undefined, undefined), null);
  assert.equal(resolveHttpsListenerFiles(" ", ""), null);
  assert.deepEqual(resolveHttpsListenerFiles("/c.pem", "/k.pem"), { certFile: "/c.pem", keyFile: "/k.pem" });
  assert.throws(() => resolveHttpsListenerFiles("/c.pem", undefined), /both/);
  assert.throws(() => resolveHttpsListenerFiles(undefined, "/k.pem"), /both/);
});

test("an HTTP/2 request without host takes it from :authority, and a present host wins", () => {
  const h2 = { ":authority": "site.bud-proxy.localhost:3000" } as Record<string, string>;
  fillHostFromAuthority(h2);
  assert.equal(h2.host, "site.bud-proxy.localhost:3000");
  const h1 = { host: "localhost:3000", ":authority": "other" } as Record<string, string>;
  fillHostFromAuthority(h1);
  assert.equal(h1.host, "localhost:3000");
});

test("web headers leave out HTTP/2 pseudo-headers and keep repeated values", () => {
  const headers = webHeadersFromRequest({
    ":authority": "localhost:3000", ":method": "GET", ":path": "/api/me", ":scheme": "https",
    cookie: "a=1", "x-forwarded-for": ["1.1.1.1", "2.2.2.2"], "x-absent": undefined,
  });
  assert.deepEqual([...headers.keys()], ["cookie", "x-forwarded-for"]);
  assert.equal(headers.get("x-forwarded-for"), "1.1.1.1, 2.2.2.2");
});

test("one port serves HTTP/2 event streams and HTTP/1.1 WebSocket upgrades", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "bud-h2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const certFile = path.join(dir, "cert.pem");
  const keyFile = path.join(dir, "key.pem");
  const openssl = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
  if (openssl.error || openssl.status !== 0) {
    t.skip("openssl is not available to make a test certificate");
    return;
  }

  const server = Fastify(httpsListenerOptions({ certFile, keyFile }));
  t.after(() => server.close());
  server.addHook("onRequest", async request => fillHostFromAuthority(request.headers));
  await server.register(websocketPlugin);
  server.get("/stream", async (request, reply) => {
    reply.raw.writeHead(200, { "content-type": "text/event-stream" });
    // As the session lookup does: web Headers from an HTTP/2 request.
    const cookie = webHeadersFromRequest(request.headers).get("cookie");
    reply.raw.end(`data: ${request.raw.httpVersion} ${request.headers.host} ${cookie}\n\n`);
  });
  server.get("/ws", { websocket: true }, socket => socket.send("connected"));
  await server.listen({ port: 0, host: "127.0.0.1" });
  const { port } = server.server.address() as AddressInfo;

  const client = http2.connect(`https://localhost:${port}`, { rejectUnauthorized: false });
  const body = await new Promise<string>((resolve, reject) => {
    const request = client.request({ ":path": "/stream", cookie: "session=s1" });
    let text = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { text += chunk; });
    request.on("end", () => resolve(text));
    request.on("error", reject);
  });
  // An open session would hold the server's close until the session times out.
  client.close();
  assert.equal(body.trim(), `data: 2.0 localhost:${port} session=s1`);

  const message = await new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(`wss://localhost:${port}/ws`, { rejectUnauthorized: false });
    socket.on("message", data => { resolve(String(data)); socket.close(); });
    socket.on("error", reject);
  });
  assert.equal(message, "connected");
});

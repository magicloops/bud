import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import type { HttpsListenerFiles } from "./config.js";

/**
 * Fastify options for serving HTTPS directly (local `pnpm dev:https`): HTTP/2
 * for browsers, so every request and event stream of a tab shares one
 * connection, and HTTP/1.1 on the same port for WebSocket upgrades (the daemon,
 * the browser viewer) and clients without HTTP/2.
 */
export function httpsListenerOptions(files: HttpsListenerFiles) {
  return {
    http2: true as const,
    https: {
      allowHTTP1: true,
      cert: readFileSync(files.certFile),
      key: readFileSync(files.keyFile),
    },
  };
}

/**
 * HTTP/2 carries the host in `:authority` and may omit `host`; code that
 * routes by host (the preview gateway, auth URLs) reads `host`.
 */
export function fillHostFromAuthority(headers: IncomingHttpHeaders): void {
  const authority = headers[":authority"];
  if (headers.host === undefined && typeof authority === "string" && authority.length > 0) {
    headers.host = authority;
  }
}

/**
 * Request headers as web `Headers`, for libraries that take them (Better Auth).
 * Under HTTP/2, Node includes the pseudo-headers (`:authority`, `:method`,
 * `:path`, `:scheme`) in `request.headers`; they are not valid header names and
 * make `Headers` throw, so they are left out. They stay on the request itself,
 * where Node's HTTP/2 compatibility layer reads the URL and method from them.
 */
export function webHeadersFromRequest(headers: IncomingHttpHeaders): Headers {
  const webHeaders = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || key.startsWith(":")) continue;
    if (Array.isArray(value)) {
      for (const entry of value) webHeaders.append(key, entry);
    } else {
      webHeaders.set(key, value);
    }
  }
  return webHeaders;
}

import { randomBytes } from "node:crypto";
import type { FastifyReply } from "fastify";

/**
 * The pages a share link's guest sees from Bud itself (plan/web-view-sharing): the
 * landing page and the errors. Self-contained, with no external resources. They
 * never name the owner or the machine, nor say why a link stopped working.
 */

export type GuestPage = "unavailable" | "not_available_now" | "slow_down";

const PAGES: Record<GuestPage, { title: string; body: string }> = {
  unavailable: {
    title: "This link no longer works",
    body: "Ask the person who sent it for a new one.",
  },
  not_available_now: {
    title: "This app isn't available right now",
    body: "The computer it runs on may be offline, or the app isn't answering. Try again later.",
  },
  slow_down: {
    title: "Too many requests",
    body: "Wait a moment, then try again.",
  },
};

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: Canvas; color: CanvasText; }
  main { max-width: 420px; width: 100%; }
  h1 { font-size: 22px; line-height: 1.3; margin: 0 0 8px; font-weight: 600; }
  p { margin: 0 0 16px; opacity: .8; }
  .label { font-weight: 600; opacity: 1; }
  .note { font-size: 14px; opacity: .65; }
  button { font: inherit; font-weight: 600; padding: 10px 20px; border-radius: 8px; border: 0;
    background: CanvasText; color: Canvas; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  [hidden] { display: none !important; }
  .brand { font-size: 13px; opacity: .5; margin-top: 32px; }
`;

const COMMON_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
};

function setHeaders(reply: FastifyReply, nonce: string, script: boolean): void {
  for (const [name, value] of Object.entries(COMMON_HEADERS)) reply.header(name, value);
  reply.header("Content-Security-Policy", [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    script ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
    script ? "connect-src 'self'" : "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "));
  reply.type("text/html; charset=utf-8");
}

function document(nonce: string, title: string, main: string, script = ""): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
${main}
<p class="brand">Shared through Bud</p>
</main>
${script ? `<script nonce="${nonce}">${script}</script>` : ""}
</body>
</html>`;
}

/** An error page, for a guest's browser navigation. */
export function sendGuestPage(reply: FastifyReply, status: number, page: GuestPage, retryAfterSeconds?: number): FastifyReply {
  const nonce = randomBytes(16).toString("base64");
  setHeaders(reply, nonce, false);
  if (retryAfterSeconds) reply.header("Retry-After", String(retryAfterSeconds));
  const { title, body } = PAGES[page];
  return reply.status(status).send(document(nonce, title, `<h1>${title}</h1>\n<p>${body}</p>`));
}

/**
 * The page a share link opens. It reads the token from the link's fragment (never
 * sent to a server, so a link preview can't use it up), shows who the link is for,
 * and uses the link only when the guest presses Continue.
 */
export function sendShareLandingPage(reply: FastifyReply): FastifyReply {
  const nonce = randomBytes(16).toString("base64");
  setHeaders(reply, nonce, true);
  const main = `<div id="loading"><p>Opening the link…</p></div>
<div id="offer" hidden>
  <h1>Someone shared an app with you</h1>
  <p>This link is for <span class="label" id="label"></span>.</p>
  <p class="note">The app runs on the computer of the person who sent the link. Only continue if you know them.</p>
  <p class="note" id="once" hidden>The link works in one browser only: continue in the one you want to use it in.</p>
  <button id="continue" type="button">Continue</button>
</div>
<div id="owner" hidden>
  <h1>This is your link</h1>
  <p>Send it to the person you're sharing with. Opening it here would use it up.</p>
</div>
<div id="error" hidden>
  <h1 id="error-title">${PAGES.unavailable.title}</h1>
  <p id="error-body">${PAGES.unavailable.body}</p>
</div>`;
  const script = `
(() => {
  const token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  const show = (id) => { for (const s of ["loading", "offer", "owner", "error"]) document.getElementById(s).hidden = s !== id; };
  const fail = (title, body) => {
    if (title) document.getElementById("error-title").textContent = title;
    if (body) document.getElementById("error-body").textContent = body;
    show("error");
  };
  const post = (path) => fetch(path, { method: "POST", credentials: "same-origin",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) })
    .then((r) => r.status === 429 ? { state: "slow_down" } : r.json());
  const slow = ${JSON.stringify([PAGES.slow_down.title, PAGES.slow_down.body])};
  const offline = ${JSON.stringify([PAGES.not_available_now.title, PAGES.not_available_now.body])};
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) { fail(); return; }
  post("/__bud/share/peek").then((result) => {
    if (result.state === "slow_down") { fail(...slow); return; }
    if (result.state !== "available") { fail(); return; }
    document.getElementById("label").textContent = result.label;
    document.getElementById("once").hidden = !result.once;
    show("offer");
  }).catch(() => fail());
  const button = document.getElementById("continue");
  button.addEventListener("click", () => {
    button.disabled = true;
    post("/__bud/share/accept").then((result) => {
      if (result.state === "accepted" && typeof result.redirect === "string" && result.redirect.startsWith("/")) {
        location.replace(result.redirect);
      } else if (result.state === "owner_link") {
        show("owner");
      } else if (result.state === "slow_down") {
        fail(...slow);
      } else if (result.state === "not_available_now") {
        fail(...offline);
      } else {
        fail();
      }
    }).catch(() => fail());
  });
})();`;
  return reply.status(200).send(document(nonce, "A shared app", main, script));
}

/** Whether a request is a browser navigation, which gets an HTML page instead of JSON. */
export function wantsHtml(headers: { accept?: string | string[]; "sec-fetch-mode"?: string | string[] }): boolean {
  const mode = Array.isArray(headers["sec-fetch-mode"]) ? headers["sec-fetch-mode"][0] : headers["sec-fetch-mode"];
  if (mode) return mode === "navigate";
  const accept = Array.isArray(headers.accept) ? headers.accept.join(",") : headers.accept ?? "";
  return accept.includes("text/html");
}

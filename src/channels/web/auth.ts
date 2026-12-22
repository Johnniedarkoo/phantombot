/**
 * Web channel authentication: trust the Tailscale identity Serve attaches.
 *
 * The backend binds loopback only (enforced in config), and Tailscale Serve
 * is the only thing in front of it. Serve sets `Tailscale-User-Login` on every
 * proxied request from a tailnet user and strips any copy the client sent, so
 * on a loopback socket the header is the authenticated tailnet identity.
 *
 * Three rules keep that sound:
 *   - the request must arrive from a loopback address, so nothing that can
 *     forge the header can reach the socket directly from the network;
 *   - the login must be on `allowed_logins`. There is one tier: an allowed
 *     login is the trusted principal (same grant as an allow-listed Telegram
 *     user). Everyone else gets 403;
 *   - a write must come from the app's own page (`isForeignWrite`). Serve adds
 *     the identity to every request from the owner's devices, so without this
 *     any web page open there could post a message as the owner.
 *
 * `PHANTOMBOT_WEB_DEV_LOGIN` exists for local testing without Serve: when set,
 * a loopback request WITHOUT the header is treated as that login (which must
 * still be allowed). A request that carries the header is never overridden.
 */

export const LOGIN_HEADER = "tailscale-user-login";

export type WebAuthResult =
  | { ok: true; login: string }
  | { ok: false; status: 401 | 403; reason: string };

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.toLowerCase();
  return (
    a === "::1" ||
    a.startsWith("127.") ||
    a.startsWith("::ffff:127.")
  );
}

/**
 * Whether a state-changing request was sent by a page other than this app.
 * Browsers put `Origin` on every cross-origin write and pages cannot forge it;
 * `Sec-Fetch-Site` backs it up. Requests with neither do not come from a
 * browser page. Reads need no check: without CORS headers another page cannot
 * see the response.
 */
export function isForeignWrite(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD") return false;
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return true;
  const origin = req.headers.get("origin");
  if (origin === null) return false;
  try {
    // Serve keeps the Host the browser used, port included. Compare hosts, not
    // schemes: TLS ends at Serve.
    return new URL(origin).host !== new URL(req.url).host;
  } catch {
    return true; // "null": a sandboxed frame or a file
  }
}

export interface AuthorizeInput {
  /** Remote address of the TCP peer, as the server saw it. */
  remoteAddress: string | undefined;
  headers: Headers;
  allowedLogins: readonly string[];
  /** Value of PHANTOMBOT_WEB_DEV_LOGIN, if set. */
  devLogin?: string;
}

export function authorizeWebRequest(input: AuthorizeInput): WebAuthResult {
  if (!isLoopbackAddress(input.remoteAddress)) {
    return { ok: false, status: 403, reason: "not loopback" };
  }
  const header = input.headers.get(LOGIN_HEADER)?.trim();
  const login = header && header.length > 0 ? header : input.devLogin?.trim();
  if (!login) return { ok: false, status: 401, reason: "no tailscale identity" };
  const allowed = input.allowedLogins.some(
    (l) => l.toLowerCase() === login.toLowerCase(),
  );
  if (!allowed) return { ok: false, status: 403, reason: "login not allowed" };
  return { ok: true, login: login.toLowerCase() };
}

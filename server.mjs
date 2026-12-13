import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createDrive, driveLocations, DRIVE_ID, MAX_DRIVE_ID_LENGTH } from "./drive.mjs";
import { readBytes, readDocument, MAX_FILE_BYTES, PortalError } from "./document.mjs";

const API_METHODS = new Map([
  ["/api/session", "POST"],
  ["/api/ticket", "POST"],
  ["/api/file", "POST"],
  ["/api/payment-request.docx", "GET"],
]);
const DEVELOPMENT_ORIGINS = new Set([
  "https://dev.tdwg.org",
  "http://127.0.0.1:4000",
  "http://localhost:4000",
]);
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;
const NONCE = /^[a-f0-9-]{36}$/;
const SESSION_AGE = 30 * 60_000;
const invitationMessage = "Use a valid invitation link from the TDWG Treasurer.";

function sessionSecret(secret) {
  if (!/^[A-Za-z0-9_-]{64}$/.test(secret ?? "")) throw new Error("Missing session secret.");
  return secret;
}

function sign(secret, fields) {
  return createHmac("sha256", secret).update(JSON.stringify(fields)).digest("base64url");
}

function verify(secret, signature, fields) {
  if (!SIGNATURE.test(signature ?? "")) return false;
  const expected = sign(secret, fields);
  return timingSafeEqual(Buffer.from(signature, "base64url"), Buffer.from(expected, "base64url"));
}

async function startSession(request, env, destination) {
  const invalid = new PortalError(404, invitationMessage);
  const folder = new TextDecoder().decode(await readBytes(request, MAX_DRIVE_ID_LENGTH, invalid));
  if (!DRIVE_ID.test(folder) || folder === env.PORTAL_INTAKE_PARENT || !await destination.isIntakeFolder(folder)) {
    throw invalid;
  }

  const secret = sessionSecret(env.PORTAL_SECRET);
  const nonce = randomUUID();
  const expires = String(Date.now() + SESSION_AGE);
  const signature = sign(secret, ["session", folder, expires, nonce]);
  const session = [folder, expires, nonce, signature].join(".");
  const html = await readFile(new URL("./assets/form.html", import.meta.url), "utf8");
  return Response.json({ session, html, maxFileBytes: MAX_FILE_BYTES });
}

function sessionFor(request, env) {
  const token = request.headers.get("X-TDWG-Session");
  const fields = token?.split(".") ?? [];
  const [folder, expires, nonce, signature] = fields;
  if (
    fields.length !== 4 || !DRIVE_ID.test(folder) || folder === env.PORTAL_INTAKE_PARENT || !NONCE.test(nonce)
    || !/^\d{13}$/.test(expires) || Number(expires) <= Date.now()
  ) return null;

  const secret = sessionSecret(env.PORTAL_SECRET);
  if (!verify(secret, signature, ["session", folder, expires, nonce])) return null;
  return { folder, secret, token };
}

function secure(response, origin) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("Vary", "Origin");
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  return new Response(response.body, { status: response.status, headers });
}

export function createPortal({ drive = createDrive } = {}) {
  return {
    async fetch(request, env) {
      const origin = request.headers.get("Origin");
      if (!origin || (origin !== env.PORTAL_FRONTEND_ORIGIN && !DEVELOPMENT_ORIGINS.has(origin))) {
        return secure(Response.json({ message: "Page unavailable." }, { status: 403 }));
      }
      try {
        return secure(await route(request, env), origin);
      } catch (error) {
        const status = error instanceof PortalError ? error.status : 503;
        const message = error instanceof PortalError
          ? error.message : "The upload service is temporarily unavailable. Please try again.";
        return secure(Response.json({ message }, { status }), origin);
      }
    },
  };

  async function route(request, env) {
    const path = new URL(request.url).pathname;
    const method = API_METHODS.get(path);
    if (!method) return Response.json({ message: "Page unavailable." }, { status: 404 });
    if (request.method === "OPTIONS" && request.headers.get("Access-Control-Request-Method") === method) {
      return new Response(null, { status: 204, headers: {
        "Access-Control-Allow-Methods": method,
        "Access-Control-Allow-Headers": "Content-Type, X-TDWG-Session, X-TDWG-Ticket, X-TDWG-Filename",
      } });
    }
    if (request.method !== method) return new Response(null, { status: 405, headers: { Allow: method } });
    if (path === "/api/session") return startSession(request, env, drive(env));

    const session = sessionFor(request, env);
    if (!session) throw new PortalError(403, "Open your invitation link again to start a new session.");
    const destination = drive(env);

    if (path === "/api/payment-request.docx") {
      if (!await destination.isIntakeFolder(session.folder)) {
        throw new PortalError(403, "This upload link is no longer available.");
      }
      const body = await destination.paymentForm();
      return new Response(body, { headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Content-Disposition": 'attachment; filename="TDWG-Payment-Request-Form.docx"',
      } });
    }
    if (path === "/api/ticket") {
      const id = await destination.allocateId(session.folder);
      if (!DRIVE_ID.test(id)) throw new Error("Invalid allocated ID.");
      const signature = sign(session.secret, ["file", id, session.token]);
      return Response.json({ ticket: id + "." + signature });
    }

    const [id, signature, extra] = (request.headers.get("X-TDWG-Ticket") ?? "").split(".");
    if (!DRIVE_ID.test(id) || extra !== undefined
        || !verify(session.secret, signature, ["file", id, session.token])) {
      throw new PortalError(403, "Open your invitation link again to start a new upload session.");
    }
    const file = await readDocument(request);
    await destination.upload(session.folder, id, file);
    return Response.json({ saved: true });
  }
}

function startServer(settings) {
  const origin = new URL(settings.PORTAL_FRONTEND_ORIGIN);
  if (origin.protocol !== "https:" || origin.origin !== settings.PORTAL_FRONTEND_ORIGIN) {
    throw new Error("PORTAL_FRONTEND_ORIGIN must be the TDWG website's exact HTTPS origin.");
  }
  driveLocations(settings);

  const portal = createPortal();
  return createServer(async (incoming, outgoing) => {
    try {
      const options = { method: incoming.method, headers: incoming.headers };
      if (incoming.method !== "GET" && incoming.method !== "HEAD") {
        options.body = Readable.toWeb(incoming);
        options.duplex = "half";
      }
      // The API routes by path and checks the configured website Origin separately.
      const request = new Request("http://portal.invalid" + incoming.url, options);
      const response = await portal.fetch(request, settings);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
      else outgoing.end();
    } catch {
      if (!outgoing.headersSent && !outgoing.destroyed) outgoing.writeHead(400).end("Request unavailable.");
    }
  }).listen(Number(settings.PORT ?? 8080), "0.0.0.0");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer(process.env);
}

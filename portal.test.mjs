import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { MAX_FILE_BYTES, PortalError } from "./document.mjs";
import { createDrive } from "./drive.mjs";
import { createPortal } from "./server.mjs";
import { sendConfirmation } from "./confirmation.mjs";

const SITE = "https://www.tdwg.example";
const API = "https://backend.example";
const locations = {
  PORTAL_DRIVE_ROOT: "test-shared-drive",
  PORTAL_INTAKE_PARENT: "test-intake-folder",
  PORTAL_FORM_ID: "test-payment-form",
};
const { PORTAL_DRIVE_ROOT: DRIVE_ROOT, PORTAL_INTAKE_PARENT: INTAKE_PARENT } = locations;
const PDF = new TextEncoder().encode("%PDF-1.7\n%%EOF");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(origin = SITE, emailAvailable = true) {
  const keys = ["folder-one", "folder-two"];
  const folders = new Set(keys);
  const env = {
    ...locations,
    PORTAL_FRONTEND_ORIGIN: SITE,
    PORTAL_SECRET: randomBytes(48).toString("base64url"),
  };
  const uploads = [];
  const sent = [];
  const confirmations = new Map();
  const sentRecords = new Set();
  let nextId = 0;
  const portal = createPortal({
    drive: () => ({
      isIntakeFolder: async (folder) => folders.has(folder),
      allocateId: async (folder) => folder + "-id-" + ++nextId,
      upload: async (...args) => {
        if (uploads.some((entry) => entry[1] === args[1])) return false;
        uploads.push(args);
        return true;
      },
      verifySubmission: async (folder, ids) => {
        if (!ids.every(id => uploads.some(entry => entry[0] === folder && entry[1] === id))) {
          throw new PortalError(400, "The uploaded documents could not be confirmed.");
        }
      },
      confirmationSent: async id => sentRecords.has(id),
      markConfirmationSent: async id => sentRecords.add(id),
      paymentForm: async () => new TextEncoder().encode("Sample Word response"),
    }),
    email: async (_env, contact) => {
      if (!emailAvailable) throw new Error("Email unavailable.");
      sent.push(contact);
    },
  });
  const request = (path, init = {}) => portal.fetch(new Request(API + path, {
    ...init, headers: { Origin: origin, ...init.headers },
  }), env);
  async function session(key = keys[0]) {
    const response = await request("/api/session", { method: "POST", body: key });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
    assert.equal(response.headers.get("Set-Cookie"), null);
    const payload = await response.json();
    assert.deepEqual(Object.keys(payload).sort(), ["confirmationTicket", "maxFileBytes", "session"]);
    assert.equal(payload.maxFileBytes, MAX_FILE_BYTES);
    const { session } = payload;
    assert.equal(typeof session, "string");
    confirmations.set(session, payload.confirmationTicket);
    return { "X-TDWG-Session": session };
  }
  async function ticket(headers) {
    const response = await request("/api/ticket", { method: "POST", headers });
    assert.equal(response.status, 200);
    return (await response.json()).ticket;
  }
  const file = (headers, grant, body = PDF, filename = "claim.pdf") => request("/api/file", {
    method: "POST", body, headers: {
      ...headers, "X-TDWG-Ticket": grant, "Content-Type": "application/octet-stream", "X-TDWG-Filename": filename,
    },
  });
  const complete = (headers, files, contact = { givenName: "Jane", familyName: "Example", email: "jane@example.com" }) =>
    request("/api/complete", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ...contact, confirmationTicket: confirmations.get(headers["X-TDWG-Session"]), files }),
    });
  return { request, keys, session, ticket, file, uploads, folders, env, sent, complete };
}

test("the API requires a valid invitation before issuing an upload session", async () => {
  const { request } = await fixture();
  for (const body of ["", "wrong", INTAKE_PARENT, DRIVE_ROOT, "a".repeat(201)]) {
    const response = await request("/api/session", { method: "POST", body });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).session, undefined);
  }
  for (const path of ["ticket", "file", "complete", "payment-request.docx"]) {
    assert.equal((await request("/api/" + path, { method: path.endsWith("docx") ? "GET" : "POST" })).status, 403);
  }
});

test("the TDWG sites and local Jekyll can open an invitation and upload", async () => {
  for (const origin of [SITE, "https://dev.tdwg.org", "http://127.0.0.1:4000", "http://localhost:4000"]) {
    const { request, session, ticket, file, uploads } = fixture(origin);
    const preflight = await request("/api/file", { method: "OPTIONS", headers: {
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,x-tdwg-session,x-tdwg-ticket,x-tdwg-filename",
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
    assert.equal(preflight.headers.get("Vary"), "Origin");
    assert.match(preflight.headers.get("Access-Control-Allow-Headers"), /X-TDWG-Session/);
    assert.equal(preflight.headers.get("Access-Control-Allow-Credentials"), null);

    const noInvitation = await request("/api/session", { method: "POST", body: "" });
    assert.equal(noInvitation.status, 404);
    const headers = await session();
    const response = await file(headers, await ticket(headers));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
    assert.equal(uploads.length, 1);
  }
});

test("the API rejects unlisted origins", async () => {
  const { request, keys } = fixture();
  for (const origin of ["https://dev.tdwg.org.example", "http://dev.tdwg.org", "http://localhost:4001", "null", ""]) {
    const denied = await request("/api/session", {
      method: "POST", body: keys[0], headers: { Origin: origin },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  }
  assert.equal((await request("/api/different", { method: "OPTIONS" })).status, 404);
});

test("the authorized payment form response has no storage provider URL or redirect", async () => {
  const { request, session } = await fixture();
  const response = await request("/api/payment-request.docx", { headers: await session() });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Disposition"), /TDWG-Payment-Request-Form\.docx/);
  assert.equal(response.headers.get("Location"), null);
  assert.equal(await response.text(), "Sample Word response");
});

test("uploads are bound to the assigned folder and the current invitation session", async () => {
  const { keys, session, ticket, file, uploads } = await fixture();
  const first = await session();
  const grant = await ticket(first);
  const second = await session(keys[1]);
  assert.equal((await file({ ...first, Origin: "https://another.example" }, grant)).status, 403);
  assert.equal((await file(second, grant)).status, 403);
  assert.equal(uploads.length, 0);
  const secondGrant = await ticket(second);
  const response = await file(second, secondGrant, PDF, encodeURIComponent("費用.pdf"));
  assert.deepEqual(await response.json(), { saved: true });
  assert.deepEqual(uploads, [["folder-two", secondGrant.split(".")[0], {
    name: "費用.pdf", mimeType: "application/pdf", bytes: PDF,
  }]]);
});

test("confirmation requires saved files and sends only once per submission", async () => {
  const { session, ticket, file, complete, uploads, sent } = fixture();
  const headers = await session();
  const requestForm = await ticket(headers);
  const receipt = await ticket(headers);
  assert.equal((await file(headers, requestForm)).status, 200);
  assert.equal((await complete(headers, [requestForm, receipt])).status, 400);
  assert.equal(sent.length, 0);
  assert.equal((await file(headers, receipt)).status, 200);
  assert.equal((await complete(headers, [requestForm, receipt], {
    givenName: "Jane", familyName: "", email: "jane@example.com",
  })).status, 400);
  const concurrent = await Promise.all([
    complete(headers, [requestForm, receipt]),
    complete(headers, [requestForm, receipt]),
  ]);
  assert.ok(concurrent.every(response => response.status === 200));
  assert.deepEqual(await (await complete(headers, [requestForm, receipt])).json(), { confirmationSent: true });
  assert.deepEqual(sent, [{ givenName: "Jane", familyName: "Example", email: "jane@example.com" }]);
  assert.equal(uploads.length, 3);
  const record = JSON.parse(new TextDecoder().decode(uploads[2][2].bytes));
  assert.equal(record.email, "jane@example.com");
  assert.equal(record.files.length, 2);
});

test("a failed confirmation email leaves the finished submission in Drive", async () => {
  const { session, ticket, file, complete, uploads, sent } = fixture(SITE, false);
  const headers = await session();
  const grant = await ticket(headers);
  assert.equal((await file(headers, grant)).status, 200);
  assert.deepEqual(await (await complete(headers, [grant])).json(), { confirmationSent: false });
  assert.deepEqual(await (await complete(headers, [grant])).json(), { confirmationSent: false });
  assert.equal(uploads.length, 2);
  assert.equal(sent.length, 0);
});

test("the confirmation email uses the authorized treasurer mailbox", async () => {
  const env = { PORTAL_GMAIL_CREDENTIALS: JSON.stringify({
    client_id: "test-client", client_secret: "test-secret", refresh_token: "test-refresh",
  }) };
  const contact = { givenName: "Jane", familyName: "Example", email: "jane@example.com" };
  const calls = [];
  await sendConfirmation(env, contact, async (url, options) => {
    calls.push(url);
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "test-access" });
    }
    assert.equal(url, "https://gmail.googleapis.com/gmail/v1/users/treasurer%40tdwg.org/messages/send");
    assert.equal(options.headers.Authorization, "Bearer test-access");
    const mime = Buffer.from(JSON.parse(options.body).raw, "base64url").toString();
    assert.match(mime, /To: jane@example\.com/);
    assert.match(mime, /Subject: TDWG payment request received/);
    return Response.json({ id: "test-message" });
  });
  assert.equal(calls.length, 2);
});

test("invalid and oversized files never reach the storage adapter", async () => {
  const { session, ticket, file, uploads } = await fixture();
  const headers = await session();
  const grant = await ticket(headers);
  assert.equal((await file(headers, grant, new Uint8Array([0]))).status, 415);
  assert.equal((await file(headers, grant, new Uint8Array(MAX_FILE_BYTES + 1))).status, 413);
  assert.equal(uploads.length, 0);
});

test("signed sessions work after 30 minutes and still require an active folder", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { keys, folders, session, ticket, file, env, request } = fixture();
  const headers = await session();
  const [, nonce, signature] = headers["X-TDWG-Session"].split(".");
  const uploadTicket = await ticket(headers);
  const legacyExpiry = String(Date.now() + 30 * 60_000);
  const legacySignature = createHmac("sha256", env.PORTAL_SECRET)
    .update(JSON.stringify(["session", keys[0], legacyExpiry, nonce])).digest("base64url");
  const legacySession = [keys[0], legacyExpiry, nonce, legacySignature].join(".");

  t.mock.timers.tick(31 * 60_000);
  assert.equal((await request("/api/payment-request.docx", { headers })).status, 200);
  assert.equal((await file(headers, uploadTicket)).status, 200);
  assert.equal((await request("/api/payment-request.docx", {
    headers: { "X-TDWG-Session": legacySession },
  })).status, 200);
  assert.equal((await request("/api/payment-request.docx", {
    headers: { "X-TDWG-Session": [keys[1], nonce, signature].join(".") },
  })).status, 403);
  folders.delete(keys[0]);
  assert.equal((await request("/api/payment-request.docx", { headers })).status, 403);
  assert.equal((await request("/api/session", { method: "POST", body: keys[0] })).status, 404);
});

test("invalid or missing runtime Drive locations fail closed", () => {
  for (const env of [{}, { ...locations, PORTAL_FORM_ID: "https://example.com/form" },
    { ...locations, PORTAL_INTAKE_PARENT: DRIVE_ROOT }]) {
    assert.throws(() => createDrive(env), /distinct Drive IDs/);
  }
});

test("the server uses a Drive-scoped token and verifies a duplicate-free shared-drive retry", async () => {
  const account = "tdwg-drive@tdwg-example.iam.gserviceaccount.com";
  const child = {
    driveId: DRIVE_ROOT, parents: [INTAKE_PARENT], trashed: false,
    mimeType: "application/vnd.google-apps.folder", capabilities: { canAddChildren: true },
  };
  let candidate = child;
  let creates = 0;
  let tokenExchanges = 0;
  const drive = createDrive({ ...locations, PORTAL_DRIVE_ACCOUNT: account }, async (resource, options) => {
    const url = new URL(resource);
    if (url.hostname === "metadata.google.internal") {
      assert.equal(options.headers["Metadata-Flavor"], "Google");
      return Response.json({ access_token: "runtime-token" });
    }
    if (url.hostname === "iamcredentials.googleapis.com") {
      tokenExchanges++;
      assert.match(decodeURIComponent(url.pathname), new RegExp(account + ":generateAccessToken$"));
      assert.equal(options.headers.Authorization, "Bearer runtime-token");
      assert.deepEqual(JSON.parse(options.body).scope, ["https://www.googleapis.com/auth/drive"]);
      return Response.json({ accessToken: "drive-token", expireTime: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(options.headers.Authorization, "Bearer drive-token");
    if (url.pathname === `/drive/v3/files/${locations.PORTAL_FORM_ID}/export`) {
      assert.match(url.searchParams.get("mimeType"), /wordprocessingml/);
      return new Response("Exported payment form");
    }
    assert.equal(url.searchParams.get("supportsAllDrives"), "true");
    if (url.pathname.endsWith("/folder")) return Response.json(candidate);
    if (url.pathname.endsWith("/unknown")) return new Response(null, { status: 404 });
    if (url.pathname.startsWith("/upload/")) {
      creates++;
      assert.match(new TextDecoder().decode(options.body), /"parents":\["folder"\]/);
      assert.match(new TextDecoder().decode(options.body), /%PDF-1\.7/);
      return new Response(null, { status: 409 });
    }
    return Response.json({
      driveId: DRIVE_ROOT, parents: ["folder"], trashed: false, name: "claim.pdf", sha256Checksum: sha256(PDF),
    });
  });
  const file = { name: "claim.pdf", mimeType: "application/pdf", bytes: PDF };
  assert.equal(await new Response(await drive.paymentForm()).text(), "Exported payment form");
  assert.equal(await drive.isIntakeFolder(INTAKE_PARENT), false);
  assert.equal(await drive.isIntakeFolder("unknown"), false);
  for (const item of [
    { ...child, parents: [DRIVE_ROOT] },
    { ...child, parents: ["nested-parent"] },
    { ...child, driveId: "another-drive" },
    { ...child, trashed: true },
    { ...child, mimeType: "application/vnd.google-apps.shortcut" },
    { ...child, capabilities: { canAddChildren: false } },
  ]) {
    candidate = item;
    assert.equal(await drive.isIntakeFolder("folder"), false);
  }
  await assert.rejects(drive.upload("folder", "file", file), { status: 403 });
  assert.equal(creates, 0);
  candidate = child;
  assert.equal(await drive.isIntakeFolder("folder"), true);
  await drive.upload("folder", "file", file);
  await assert.rejects(drive.upload("folder", "file", { ...file, name: "wrong.pdf" }), /Conflicting upload/);
  assert.equal(tokenExchanges, 1);
});

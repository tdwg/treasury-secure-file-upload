import { createHash } from "node:crypto";
import { PortalError } from "./document.mjs";

export const MAX_DRIVE_ID_LENGTH = 200;
export const DRIVE_ID = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_DRIVE_ID_LENGTH}}$`);
const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const FILES = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const METADATA_TOKEN = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const CREDENTIALS_API = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/";
const SCOPE = "https://www.googleapis.com/auth/drive";
let cachedToken;

export function driveLocations(env) {
  const sharedDrive = env.PORTAL_DRIVE_ROOT;
  const intakeFolder = env.PORTAL_INTAKE_PARENT;
  const paymentForm = env.PORTAL_FORM_ID;
  const ids = [sharedDrive, intakeFolder, paymentForm];
  if (!ids.every((id) => typeof id === "string" && DRIVE_ID.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error("Set PORTAL_DRIVE_ROOT, PORTAL_INTAKE_PARENT, and PORTAL_FORM_ID to distinct Drive IDs.");
  }
  return { sharedDrive, intakeFolder, paymentForm };
}

export function createDrive(env, request = globalThis.fetch) {
  const { sharedDrive, intakeFolder, paymentForm } = driveLocations(env);

  async function call(endpoint, query, options = {}) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams(query);
    const token = await accessToken(env.PORTAL_DRIVE_ACCOUNT, request);
    return request(url, {
      ...options,
      headers: { ...options.headers, Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  }

  async function fileMetadata(id, fields) {
    return readJson(await call(FILES + "/" + encodeURIComponent(id), { fields, supportsAllDrives: "true" }));
  }

  function insideFolder(item, parent) {
    return item.driveId === sharedDrive && item.trashed === false
      && item.parents?.length === 1 && item.parents[0] === parent;
  }

  async function isIntakeFolder(folder) {
    if (folder === intakeFolder) return false;
    const response = await call(FILES + "/" + encodeURIComponent(folder), {
      fields: "driveId,parents,trashed,mimeType,capabilities(canAddChildren)",
      supportsAllDrives: "true",
    });
    if (response.status === 404) return false;
    const item = await readJson(response);
    return insideFolder(item, intakeFolder) && item.mimeType === "application/vnd.google-apps.folder"
      && item.capabilities?.canAddChildren === true;
  }

  async function requireIntakeFolder(folder) {
    if (!await isIntakeFolder(folder)) throw new PortalError(403, "This upload link is no longer available.");
  }

  return {
    isIntakeFolder,

    async paymentForm() {
      const response = await call(FILES + "/" + encodeURIComponent(paymentForm) + "/export", { mimeType: WORD_MIME });
      if (!response.ok || !response.body) throw new Error("Payment form export unavailable.");
      return response.body;
    },

    async allocateId(folder) {
      await requireIntakeFolder(folder);
      const response = await call(FILES + "/generateIds", { count: "1", space: "drive" });
      const { ids } = await readJson(response);
      if (typeof ids?.[0] !== "string") throw new Error("No file ID returned.");
      return ids[0];
    },

    async verifySubmission(folder, ids) {
      await requireIntakeFolder(folder);
      const items = await Promise.all(ids.map(id => fileMetadata(id, "driveId,parents,trashed,mimeType,name")));
      const paymentTypes = ["application/pdf", WORD_MIME];
      const receiptTypes = ["application/pdf", "image/jpeg", "image/png"];
      if (!items.every((item, index) => insideFolder(item, folder)
          && typeof item.name === "string" && item.name.length > 0
          && (index === 0 ? paymentTypes : receiptTypes).includes(item.mimeType))) {
        throw new PortalError(400, "The uploaded documents could not be confirmed.");
      }
      return { paymentForm: items[0].name, receipts: items.slice(1).map(item => item.name) };
    },

    async confirmationSent(id) {
      const metadata = await fileMetadata(id, "appProperties");
      return metadata.appProperties?.confirmationSent === "true";
    },

    async markConfirmationSent(id) {
      await readJson(await call(FILES + "/" + encodeURIComponent(id), {
        fields: "id", supportsAllDrives: "true",
      }, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appProperties: { confirmationSent: "true" } }),
      }));
    },

    async upload(folder, id, file) {
      await requireIntakeFolder(folder);
      const boundary = "tdwg-" + crypto.randomUUID();
      const metadata = { id, name: file.name, mimeType: file.mimeType, parents: [folder] };
      const encoder = new TextEncoder();
      const prefix = encoder.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`
        + JSON.stringify(metadata) + `\r\n--${boundary}\r\nContent-Type: ${file.mimeType}\r\n\r\n`);
      const suffix = encoder.encode(`\r\n--${boundary}--\r\n`);
      const body = new Uint8Array(prefix.length + file.bytes.length + suffix.length);
      body.set(prefix);
      body.set(file.bytes, prefix.length);
      body.set(suffix, prefix.length + file.bytes.length);
      const response = await call(UPLOAD, { uploadType: "multipart", supportsAllDrives: "true", fields: "id" }, {
        method: "POST",
        headers: { "Content-Type": "multipart/related; boundary=" + boundary },
        body,
      });

      if (response.status === 409) {
        // A retry can encounter a file created before the browser lost its response.
        const item = await fileMetadata(id, "driveId,parents,trashed,name,sha256Checksum");
        const checksum = createHash("sha256").update(file.bytes).digest("hex");
        if (insideFolder(item, folder) && item.name === file.name && item.sha256Checksum === checksum) {
          return false;
        }
        throw new Error("Conflicting upload.");
      }
      if ((await readJson(response)).id !== id) throw new Error("Upload was not confirmed.");
      return true;
    },
  };
}

async function readJson(response) {
  if (!response.ok) throw new Error("Storage request failed.");
  return response.json();
}

async function accessToken(account, request) {
  if (cachedToken?.account === account && cachedToken?.expires > Date.now()) {
    return cachedToken.token;
  }
  if (!/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(account ?? "")) {
    throw new Error("Missing Drive service account.");
  }
  const metadata = await request(METADATA_TOKEN, {
    headers: { "Metadata-Flavor": "Google" },
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  const { access_token: serviceToken } = await readJson(metadata);
  if (typeof serviceToken !== "string" || !serviceToken) throw new Error("Missing runtime access token.");
  // Cloud Run's attached identity authorizes this request for a token with the Drive scope.
  const response = await request(CREDENTIALS_API + encodeURIComponent(account) + ":generateAccessToken", {
    method: "POST",
    headers: { Authorization: "Bearer " + serviceToken, "Content-Type": "application/json" },
    body: JSON.stringify({ scope: [SCOPE] }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const { accessToken: token, expireTime } = await readJson(response);
  const expires = Date.parse(expireTime);
  if (typeof token !== "string" || !token || !(expires > Date.now())) throw new Error("Storage sign-in failed.");
  cachedToken = { account, expires: expires - 60_000, token };
  return token;
}

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PortalError, readBytes } from "./document.mjs";

const SENDER = "treasurer@tdwg.org";
const SUBJECT = "TDWG payment request received";

function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// Strip template markup before decoding escaped names and filenames.
function plainText(html) {
  return [...html.matchAll(/<(p|h2)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map(([, , paragraph]) => paragraph.trim().replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'").replaceAll("&nbsp;", " ").replaceAll("&amp;", "&"))
    .join("\n\n");
}

function mimePart(type, content, headers = []) {
  const bytes = typeof content === "string" ? Buffer.from(content.replace(/\r?\n/g, "\r\n")) : content;
  return [
    "Content-Type: " + type,
    ...headers,
    "Content-Transfer-Encoding: base64",
    "",
    bytes.toString("base64").match(/.{1,76}/g).join("\r\n"),
  ].join("\r\n");
}

async function confirmationMessage(contact) {
  const template = await readFile(new URL("./confirmation.html", import.meta.url), "utf8");
  const id = randomUUID();
  const images = [];
  let html = template;
  for (const file of ["tdwg-header.png", "tdwg-footer.png"]) {
    const path = "assets/" + file;
    const cid = `${id}.${file}@tdwg.org`;
    const image = await readFile(new URL(path, import.meta.url));
    html = html.replace(`src="${path}"`, `src="cid:${cid}"`);
    images.push("--tdwg-related", mimePart("image/png", image, [
      `Content-ID: <${cid}>`,
      `Content-Disposition: inline; filename="${file}"`,
    ]));
  }
  const receipts = contact.receipts ?? [];
  if (!receipts.length) {
    html = html.replace(/<!-- receipts -->[\s\S]*?<!-- \/receipts -->/, "");
  }
  const fields = {
    givenName: escapeHtml(contact.givenName),
    familyName: escapeHtml(contact.familyName),
    paymentForm: escapeHtml(contact.paymentForm ?? "Completed payment request form"),
    receipts: receipts.map(escapeHtml).join("<br>"),
  };
  html = html.replace(/\{\{(givenName|familyName|paymentForm|receipts)\}\}/g, (_, key) => fields[key]);
  const text = plainText(html);

  // The HTML and its inline logos form one alternative to the plain-text receipt.
  return [
    `From: TDWG Treasurer <${SENDER}>`,
    `To: ${contact.email}`,
    `Subject: ${SUBJECT}`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="tdwg-alternative"',
    "",
    "--tdwg-alternative",
    mimePart("text/plain; charset=UTF-8", text),
    "--tdwg-alternative",
    'Content-Type: multipart/related; type="text/html"; boundary="tdwg-related"',
    "",
    "--tdwg-related",
    mimePart("text/html; charset=UTF-8", html),
    ...images,
    "--tdwg-related--",
    "--tdwg-alternative--",
    "",
  ].join("\r\n");
}

export async function readSubmission(request) {
  const invalid = new PortalError(400, "Check your name, email address, and selected documents.");
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(await readBytes(request, 8192, invalid)));
  } catch {
    throw invalid;
  }
  const { givenName, familyName, email, files, confirmationTicket } = data ?? {};
  const validName = name => typeof name === "string" && name.trim().length > 0
    && name.length <= 100 && !/[\u0000-\u001f\u007f]/.test(name);
  const validEmail = typeof email === "string" && email.length <= 254
    && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(email);
  if (!validName(givenName) || !validName(familyName) || !validEmail
      || typeof confirmationTicket !== "string" || !Array.isArray(files)
      || files.length < 1 || files.length > 11 || !files.every(file => typeof file === "string")
      || new Set(files).size !== files.length) {
    throw invalid;
  }
  return {
    contact: { givenName: givenName.trim(), familyName: familyName.trim(), email },
    confirmationTicket,
    files,
  };
}

export async function sendConfirmation(env, contact, request = globalThis.fetch) {
  const credentials = JSON.parse(env.PORTAL_GMAIL_CREDENTIALS ?? "{}");
  const { client_id, client_secret, refresh_token } = credentials;
  if (!client_id || !client_secret || !refresh_token) {
    throw new Error("Missing Gmail credentials.");
  }
  const tokenResponse = await request("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: "refresh_token" }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenResponse.ok) throw new Error("Gmail authorization failed.");
  const { access_token: token } = await tokenResponse.json();
  if (!token) throw new Error("Missing Gmail access token.");

  const mime = await confirmationMessage(contact);
  const response = await request(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(SENDER)}/messages/send`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ raw: Buffer.from(mime).toString("base64url") }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Gmail could not send the confirmation.");
}

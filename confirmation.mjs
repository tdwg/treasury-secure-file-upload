import { PortalError, readBytes } from "./document.mjs";

const SENDER = "treasurer@tdwg.org";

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

  const message = [
    `Dear ${contact.givenName} ${contact.familyName},`,
    "",
    "We have received your payment request and supporting documents through TDWG’s secure upload page.",
    "",
    "Thank you,",
    "TDWG Treasurer",
  ].join("\r\n");
  const mime = [
    `From: TDWG Treasurer <${SENDER}>`,
    `To: ${contact.email}`,
    "Subject: TDWG payment request received",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(message).toString("base64").match(/.{1,76}/g).join("\r\n"),
  ].join("\r\n");
  const response = await request(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(SENDER)}/messages/send`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ raw: Buffer.from(mime).toString("base64url") }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Gmail could not send the confirmation.");
}

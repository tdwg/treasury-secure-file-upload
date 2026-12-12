export const MAX_FILE_BYTES = 5_000_000;
const FILE_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};

export class PortalError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function readBytes(request, maxBytes, limitError) {
  if (Number(request.headers.get("Content-Length")) > maxBytes) throw limitError;
  if (!request.body) return new Uint8Array(0);
  const chunks = [];
  let length = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw limitError;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readDocument(request) {
  if (request.headers.get("Content-Type") !== "application/octet-stream"
      || request.headers.has("Content-Encoding")) {
    throw new PortalError(415, "Please choose a PDF, DOCX, JPG, or PNG file.");
  }
  let filename;
  try {
    filename = decodeURIComponent(request.headers.get("X-TDWG-Filename") ?? "").split(/[\\/]/)
      .pop().normalize("NFC").replace(/\p{C}/gu, "").trim().replace(/^\.+|[. ]+$/g, "");
  } catch {
    throw new PortalError(415, "Rename the file and try again.");
  }
  const parts = filename.match(/^(.+)\.(pdf|docx|jpe?g|png)$/i);
  if (!parts) throw new PortalError(415, "Please choose a PDF, DOCX, JPG, or PNG file.");
  const bytes = await readBytes(request, MAX_FILE_BYTES, new PortalError(413, "Each file must be 5 MB or smaller."));
  const extension = parts[2].toLowerCase();
  if (!matchesType(bytes, extension)) {
    throw new PortalError(415, "The file is empty or its contents do not match its file extension.");
  }
  const name = Array.from(parts[1]).slice(0, 150).join("") + "." + parts[2];
  return { name, mimeType: FILE_TYPES[extension], bytes };
}

export function matchesType(bytes, extension) {
  const startsWith = (prefix) => prefix.every((byte, index) => bytes[index] === byte);
  if (extension === "pdf") return startsWith([37, 80, 68, 70, 45]);
  if (extension === "png") return startsWith([137, 80, 78, 71, 13, 10, 26, 10]);
  if (extension === "jpg" || extension === "jpeg") return startsWith([255, 216, 255]);
  return extension === "docx" && startsWith([80, 75, 3, 4]) && isWordArchive(bytes);
}

function isWordArchive(bytes) {
  // Verify the Word package parts in the ZIP directory without decompressing the archive.
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let end = bytes.length - 22; end >= Math.max(0, bytes.length - 65557); end--) {
    if (data.getUint32(end, true) !== 0x06054b50 || end + 22 + data.getUint16(end + 20, true) !== bytes.length) {
      continue;
    }
    const start = data.getUint32(end + 16, true);
    if (start + data.getUint32(end + 12, true) !== end) return false;
    const expected = new Set(["[Content_Types].xml", "_rels/.rels", "word/document.xml"]);
    for (let offset = start; offset < end;) {
      if (offset + 46 > end || data.getUint32(offset, true) !== 0x02014b50) return false;
      const nameLength = data.getUint16(offset + 28, true);
      const next = offset + 46 + nameLength + data.getUint16(offset + 30, true) + data.getUint16(offset + 32, true);
      if (next > end) return false;
      if (nameLength <= 19) {
        const name = String.fromCharCode(...bytes.subarray(offset + 46, offset + 46 + nameLength));
        expected.delete(name);
      }
      offset = next;
    }
    return expected.size === 0;
  }
  return false;
}

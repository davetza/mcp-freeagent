/**
 * SSRF-guarded fetch of a receipt file (PDF/image) from an allowlisted URL,
 * returning base64 + a FreeAgent-compatible content_type + a file name.
 *
 * This is the security-critical part of the "attach a receipt by URL" feature
 * (ADR-070). The Worker holds FreeAgent write credentials, so an attacker URL
 * planted in a receipt must NOT be able to make it fetch internal endpoints.
 *
 * Controls (all enforced here):
 *  - https only;
 *  - hostname ALLOWLIST, re-checked on EVERY redirect hop (default = Stripe);
 *  - literal IP hosts rejected outright (allowlist is hostnames; an IP literal
 *    in a receipt URL is suspicious and defeats the allowlist + risks SSRF to
 *    private ranges);
 *  - redirects followed MANUALLY (max 5) so each hop is re-validated — a 302 to
 *    a non-allowlisted host is blocked (this is how the Stripe→S3 hop is gated);
 *  - streamed size cap (default 5 MB, FreeAgent's attachment limit);
 *  - magic-byte sniff: the sniffed type wins over the server's Content-Type,
 *    and a body that isn't a PDF/PNG/JPEG/GIF is rejected.
 *
 * Runtime note: written for the Cloudflare Worker fetch, where redirect:"manual"
 * exposes the Location header. On runtimes that return an opaqueredirect instead
 * (e.g. Node/undici), it fails CLOSED rather than following an unvalidated hop.
 */

export interface ReceiptAttachment {
  /** Base64-encoded bytes. */
  data: string;
  /** FreeAgent content_type (application/x-pdf | image/png | image/jpeg | image/gif). */
  content_type: string;
  file_name: string;
  /** The final URL the bytes were read from (after redirects). */
  source_url: string;
}

export class ReceiptFetchError extends Error {
  readonly name = "ReceiptFetchError" as const;
}

/**
 * Default allowlist: the SPECIFIC Stripe receipt/invoice hosts (not the whole
 * *.stripe.com apex — least privilege, Gate-2 SSRF-001) + the signed S3 host
 * they 302 to. The S3 segment is optional so BOTH regioned
 * (stripe-upload-api.s3.us-west-1.amazonaws.com) and region-less
 * (stripe-upload-api.s3.amazonaws.com) forms are accepted (avoids a
 * fail-closed availability bug if Stripe ever drops the region segment).
 * Callers can pass their own `allowlist` to extend this for other vendors.
 */
export const DEFAULT_RECEIPT_HOST_ALLOWLIST: RegExp[] = [
  /^pay\.stripe\.com$/i,
  /^files\.stripe\.com$/i,
  /^invoice\.stripe\.com$/i,
  // Stripe RECEIPT links ("Download receipt") start here, then 303 → files.stripe.com
  // (a GET resolves to application/pdf). Prefer the receipt over the invoice (the owner's
  // rule, 2026-06-04). Stripe-owned public host; the per-hop re-validation + magic-byte
  // + size cap still apply to every redirect, so this stays SSRF-contained.
  /^dashboard\.stripe\.com$/i,
  /^stripe-upload-api\.s3(\.[a-z0-9-]+)?\.amazonaws\.com$/i,
];

const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;
// Any colon in a hostname means an IPv6 literal (URL host strips the brackets).
const looksLikeIpLiteral = (host: string): boolean => IPV4_LITERAL.test(host) || host.includes(":");

function hostOf(u: string): string {
  return new URL(u).hostname;
}

function validateUrl(rawUrl: string, allowlist: RegExp[]): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ReceiptFetchError(`Not a valid URL: ${rawUrl.slice(0, 120)}`);
  }
  if (parsed.protocol !== "https:") {
    throw new ReceiptFetchError(`Refusing non-https URL (${parsed.protocol}).`);
  }
  const host = parsed.hostname;
  if (looksLikeIpLiteral(host)) {
    throw new ReceiptFetchError(`Refusing literal-IP host "${host}" (allowlist is hostnames only).`);
  }
  if (!allowlist.some((re) => re.test(host))) {
    throw new ReceiptFetchError(
      `Host "${host}" is not on the receipt-fetch allowlist. Only known receipt providers (e.g. Stripe) are permitted.`,
    );
  }
}

/** Read a response body with a hard byte cap, throwing if exceeded. */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const body = response.body;
  if (!body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new ReceiptFetchError(`Receipt exceeds the ${maxBytes}-byte cap.`);
    }
    return buf;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ReceiptFetchError(`Receipt exceeds the ${maxBytes}-byte cap.`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Magic-byte sniff → FreeAgent content_type, or null if not an accepted type. */
function sniffType(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "application/x-pdf"; // %PDF
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png"; // \x89PNG
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg"; // JPEG
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif"; // GIF8
  return null;
}

const EXT_FOR_TYPE: Record<string, string> = {
  "application/x-pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
};

function fileNameFrom(response: Response, finalUrl: string, contentType: string): string {
  const cd = response.headers.get("content-disposition");
  if (cd) {
    // filename*=UTF-8''... takes precedence over filename="..."
    const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(cd);
    const plain = /filename="?([^";]+)"?/i.exec(cd);
    const raw = star?.[1] ?? plain?.[1];
    if (raw) {
      try {
        const decoded = decodeURIComponent(raw.trim());
        const base = decoded.split(/[\\/]/).pop();
        if (base) return base.slice(0, 255);
      } catch {
        /* fall through */
      }
    }
  }
  try {
    const base = new URL(finalUrl).pathname.split("/").pop();
    if (base && /\.[a-z0-9]{2,5}$/i.test(base)) return decodeURIComponent(base).slice(0, 255);
  } catch {
    /* fall through */
  }
  return `receipt.${EXT_FOR_TYPE[contentType] ?? "bin"}`;
}

const B64_CHUNK = 0x8000;
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + B64_CHUNK));
  }
  // btoa is available on both the Workers runtime and Node 20 globals.
  return btoa(binary);
}

export interface FetchReceiptOptions {
  maxBytes?: number;
  maxRedirects?: number;
  allowlist?: RegExp[];
  /** Override the derived file name. */
  fileName?: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Validate + base64-encode raw attachment bytes that did NOT arrive via a URL
 * fetch — e.g. a Gmail attachment fetched by the Worker's Gmail API client
 * (ADR-073). Applies the SAME content floor as the URL path: the 5 MB
 * cap and the magic-byte sniff (rejects anything that isn't a PDF/PNG/JPEG/GIF,
 * regardless of what the source claimed). Shares `sniffType` / `EXT_FOR_TYPE`
 * with `fetchReceiptAttachment`, so the accepted-type list can never drift
 * between the two ingestion paths.
 *
 * No SSRF allowlist applies here: these bytes come from a TRUSTED, configured
 * source (Google's own Gmail API, reached with the Worker's credentials), not
 * an attacker-supplied URL. The content guards (type + size) still apply in full.
 */
export function buildAttachmentFromBytes(
  bytes: Uint8Array,
  opts: { maxBytes?: number; fileName?: string } = {},
): { data: string; content_type: string; file_name: string } {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  if (bytes.byteLength > maxBytes) {
    throw new ReceiptFetchError(`Attachment is ${bytes.byteLength} bytes — over the ${maxBytes}-byte cap.`);
  }
  const contentType = sniffType(bytes);
  if (!contentType) {
    throw new ReceiptFetchError(
      "Attachment is not a PDF/PNG/JPEG/GIF (magic-byte check failed) — refusing to attach it.",
    );
  }
  const file_name = (opts.fileName?.trim() || `receipt.${EXT_FOR_TYPE[contentType] ?? "bin"}`).slice(0, 255);
  return { data: bytesToBase64(bytes), content_type: contentType, file_name };
}

export async function fetchReceiptAttachment(
  rawUrl: string,
  opts: FetchReceiptOptions = {},
): Promise<ReceiptAttachment> {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 5;
  const allowlist = opts.allowlist ?? DEFAULT_RECEIPT_HOST_ALLOWLIST;
  const doFetch = opts.fetchImpl ?? fetch;

  let url = rawUrl;
  let response: Response | null = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    validateUrl(url, allowlist); // throws on protocol/IP/allowlist violation — re-checked EVERY hop
    const res = await doFetch(url, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/pdf,image/*;q=0.9,*/*;q=0.1" },
    });

    if (res.type === "opaqueredirect" || res.status === 0) {
      throw new ReceiptFetchError(
        "Opaque redirect: this runtime hides the redirect target, so it can't be re-validated. Aborting (fail-closed).",
      );
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new ReceiptFetchError(`Redirect ${res.status} from ${hostOf(url)} had no Location header.`);
      url = new URL(loc, url).toString(); // resolve relative redirects, then re-validate next loop
      continue;
    }
    response = res;
    break;
  }

  if (!response) throw new ReceiptFetchError(`Exceeded ${maxRedirects} redirects fetching the receipt.`);
  if (!response.ok) throw new ReceiptFetchError(`Receipt fetch failed: HTTP ${response.status}.`);

  const cl = response.headers.get("content-length");
  if (cl && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) {
    throw new ReceiptFetchError(`Receipt is ${cl} bytes — over the ${maxBytes}-byte cap.`);
  }

  const bytes = await readCapped(response, maxBytes);
  const contentType = sniffType(bytes);
  if (!contentType) {
    throw new ReceiptFetchError(
      "Fetched file is not a PDF/PNG/JPEG/GIF (magic-byte check failed) — refusing to attach it.",
    );
  }

  return {
    data: bytesToBase64(bytes),
    content_type: contentType,
    file_name: opts.fileName?.trim() || fileNameFrom(response, url, contentType),
    source_url: url,
  };
}

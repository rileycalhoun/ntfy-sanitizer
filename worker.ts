const ALERT_CATEGORY = /(?:^|[._-])(failed|failure|down|unreachable|crash|unhealthy|expiring|expired)(?:$|[._-])/i;
const TITLE_LIMIT = 120; // bytes, not characters: ntfy caps the encoded payload
const MESSAGE_LIMIT = 1500; // bytes
const PAYLOAD_FALLBACK_LIMIT = 400;
const BODY_LIMIT = 65536; // bytes accepted before the signature is checked
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HMAC_ALGORITHM = { name: "HMAC", hash: "SHA-256" } as const;

interface OpenshipPayload {
  message?: string;
  projectName?: string;
  serviceName?: string;
  kind?: string;
  url?: string;
}

interface OpenshipEvent {
  category?: string;
  payload?: OpenshipPayload | null;
}

function humanize(category: string): string {
  const humanized = category.replace(/[._-]/g, " ");
  return humanized.charAt(0).toUpperCase() + humanized.slice(1);
}

// Cuts to a byte budget without splitting a character, so the result is valid UTF-8.
function truncateToBytes(value: string, maxBytes: number): string {
  const bytes = encoder.encode(value);
  if (bytes.length <= maxBytes) return value;
  const truncated = decoder.decode(bytes.subarray(0, maxBytes));
  return truncated.replace(/\uFFFD+$/, "");
}

// Openship signs the raw body: X-Openship-Signature-256: sha256=<hex hmac-sha256>
// The bytes are used as received; decoding first would change a signed body.
async function hasValidSignature(
  secret: string,
  rawBody: ArrayBuffer,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), HMAC_ALGORITHM, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, rawBody);
  const hex = Array.from(new Uint8Array(mac))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const expected = "sha256=" + hex;
  if (expected.length !== signatureHeader.length) return false;
  let diff = 0;
  for (let index = 0; index < expected.length; index++) {
    diff |= expected.charCodeAt(index) ^ signatureHeader.charCodeAt(index);
  }
  return diff === 0;
}

function relayResponse(ok: boolean, upstreamStatus: number): Response {
  return new Response(JSON.stringify({ ok, status: upstreamStatus }), {
    status: ok ? 200 : 502,
    headers: { "content-type": "application/json" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("openship ntfy relay: signed POST only\n", { status: 405, headers: { allow: "POST" } });
    }
    // Fail closed: an empty token would be sent as a bare "Bearer " header.
    if (!env.NTFY_TOKEN) return new Response("relay is missing NTFY_TOKEN\n", { status: 500 });
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > BODY_LIMIT) return new Response("body too large\n", { status: 413 });
    const rawBody = await request.arrayBuffer();
    if (rawBody.byteLength > BODY_LIMIT) return new Response("body too large\n", { status: 413 });
    if (!(await hasValidSignature(env.OPENSHIP_HMAC, rawBody, request.headers.get("x-openship-signature-256")))) {
      return new Response("bad signature\n", { status: 401 });
    }
    let body: OpenshipEvent | null;
    try {
      body = JSON.parse(decoder.decode(rawBody)) as OpenshipEvent | null;
    } catch {
      return new Response("invalid json\n", { status: 400 });
    }
    const payload = body?.payload ?? {};
    // The body is untrusted JSON whatever its declared type says: check the shape.
    const category = typeof body?.category === "string" ? body.category : "openship";
    const isAlert = ALERT_CATEGORY.test(category);
    const title = humanize(category) + (payload.projectName ? " \u00b7 " + payload.projectName : "");
    const messageLines: string[] = [];
    if (payload.message) messageLines.push(String(payload.message));
    if (payload.serviceName && !String(payload.message || "").includes(payload.serviceName)) {
      messageLines.push("service: " + payload.serviceName);
    }
    if (payload.kind) messageLines.push("state: " + payload.kind);
    if (payload.url) messageLines.push(String(payload.url));
    const message = messageLines.join("\n") || JSON.stringify(payload).slice(0, PAYLOAD_FALLBACK_LIMIT);
    const notification = {
      topic: env.NTFY_TOPIC,
      title: truncateToBytes(title, TITLE_LIMIT),
      message: truncateToBytes(message, MESSAGE_LIMIT),
      priority: isAlert ? 4 : 3,
      tags: [isAlert ? "warning" : "information_source"],
      ...(typeof payload.url === "string" && /^https?:\/\//.test(payload.url) ? { click: payload.url } : {}),
    };
    const ntfyResponse = await fetch(env.NTFY_BASE_URL.replace(/\/+$/, "") + "/", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + env.NTFY_TOKEN },
      body: JSON.stringify(notification),
    }).catch(() => null);
    // A network failure must map to a status; an uncaught throw becomes a 1101 (guide 3.3).
    if (ntfyResponse === null) return relayResponse(false, 502);
    return relayResponse(ntfyResponse.ok, ntfyResponse.status);
  },
};

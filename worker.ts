const ALERT_CATEGORY = /(?:^|[._-])(failed|failure|down|unreachable|crash|unhealthy|expiring|expired)(?:$|[._-])/i;
const TITLE_LIMIT = 120; // bytes, not characters: ntfy caps the encoded payload
const MESSAGE_LIMIT = 1500; // bytes
const CLICK_LIMIT = 2048; // bytes; a longer URL is dropped rather than truncated
const BODY_LIMIT = 65536; // bytes accepted before the signature is checked
const NTFY_TIMEOUT_MS = 5000;
const LOG_FIELD_LIMIT = 1500; // bytes per logged string; matches the message budget
const LOG_SECRET =
  /(\b(?:access[-_]?token|token|secret|password|passwd|api[-_]?key|authorization|signature|hmac)\b\s*[:=]\s*|\bbearer\s+)[^\s,;&"']+/gi;
const LOGGED_PAYLOAD_KEYS = [
  "message",
  "projectName",
  "serviceName",
  "kind",
  "url",
  "errorMessage",
  "policyId",
] as const;
const REQUIRED_CONFIG = ["OPENSHIP_HMAC", "NTFY_TOKEN", "NTFY_BASE_URL", "NTFY_TOPIC"] as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HMAC_ALGORITHM = { name: "HMAC", hash: "SHA-256" } as const;

interface OpenshipPayload {
  message?: string;
  projectName?: string;
  serviceName?: string;
  kind?: string;
  url?: string;
  errorMessage?: string;
  policyId?: string;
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

// Log only the fields the sanitizer uses, with secret-looking values replaced.
function redactForLog(value: string): string {
  return truncateToBytes(value.replace(LOG_SECRET, "$1[redacted]"), LOG_FIELD_LIMIT);
}

// Read the body once, stopping before an untrusted client can make us buffer it.
async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

// Openship signs the raw body: X-Openship-Signature-256: sha256=<hex hmac-sha256>
// The bytes are used as received; decoding first would change a signed body.
async function hasValidSignature(
  secret: string,
  rawBody: Uint8Array,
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
    // Fail closed on missing config: a missing HMAC or base URL otherwise throws a 1101.
    const missingConfig = REQUIRED_CONFIG.find((key) => !env[key]);
    if (missingConfig) return new Response(`relay is missing ${missingConfig}\n`, { status: 500 });
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > BODY_LIMIT) return new Response("body too large\n", { status: 413 });
    const rawBody = await readBodyWithLimit(request, BODY_LIMIT).catch(() => undefined);
    if (rawBody === undefined) return new Response("could not read body\n", { status: 400 });
    if (rawBody === null) return new Response("body too large\n", { status: 413 });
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
    const title =
      humanize(category) +
      (typeof payload.projectName === "string" && payload.projectName ? " \u00b7 " + payload.projectName : "");
    const messageLines: string[] = [];
    const message = typeof payload.message === "string" ? payload.message : "";
    const backupError =
      !message && category === "backup.failed" && typeof payload.errorMessage === "string" ? payload.errorMessage : "";
    const backupPolicy =
      category === "backup.failed" &&
      typeof payload.policyId === "string" &&
      payload.policyId.length === 40 &&
      /^bkp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.policyId)
        ? payload.policyId
        : "";
    if (backupPolicy) messageLines.push("policy: " + backupPolicy);
    if (message) messageLines.push(message);
    if (backupError) messageLines.push(backupError);
    if (typeof payload.serviceName === "string" && payload.serviceName && !message.includes(payload.serviceName)) {
      messageLines.push("service: " + payload.serviceName);
    }
    if (typeof payload.kind === "string" && payload.kind) messageLines.push("state: " + payload.kind);
    if (typeof payload.url === "string" && payload.url) messageLines.push(payload.url);
    const click =
      typeof payload.url === "string" &&
      /^https?:\/\//.test(payload.url) &&
      encoder.encode(payload.url).length <= CLICK_LIMIT
        ? payload.url
        : undefined;
    const notification = {
      topic: env.NTFY_TOPIC,
      title: truncateToBytes(title, TITLE_LIMIT),
      message: truncateToBytes(messageLines.join("\n") || "Notification received.", MESSAGE_LIMIT),
      priority: isAlert ? 4 : 3,
      tags: [isAlert ? "warning" : "information_source"],
      ...(click ? { click } : {}),
    };
    const ntfyResponse = await fetch(env.NTFY_BASE_URL.replace(/\/+$/, "") + "/", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + env.NTFY_TOKEN },
      body: JSON.stringify(notification),
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
    }).catch(() => null);
    // A network failure must map to a status; an uncaught throw becomes a 1101 (guide 3.3).
    const relayStatus = ntfyResponse?.ok ? 200 : 502;
    const loggedPayload: Record<string, string> = {};
    for (const key of LOGGED_PAYLOAD_KEYS) {
      const value = payload[key];
      if (typeof value === "string") {
        loggedPayload[key] = key === "errorMessage" || key === "policyId" ? "[redacted]" : redactForLog(value);
      }
    }
    // One structured line per relay attempt: a redacted input/output pair is a test case.
    console.log(
      JSON.stringify({
        event: "sanitizer.request",
        status: relayStatus,
        upstreamStatus: ntfyResponse?.status ?? null,
        input: { category: redactForLog(category), payload: loggedPayload },
        output: {
          title: redactForLog(notification.title),
          message: backupError || backupPolicy ? "[redacted]" : redactForLog(notification.message),
          click: click ? redactForLog(click) : undefined,
          priority: notification.priority,
          tags: notification.tags,
        },
      }),
    );
    if (ntfyResponse === null) return relayResponse(false, 502);
    return relayResponse(ntfyResponse.ok, ntfyResponse.status);
  },
};

const ALERT = /(failed|failure|down|unreachable|crash|unhealthy|expiring|expired)/i;
const enc = new TextEncoder();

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

function humanize(cat: string): string {
  const s = String(cat || "openship").replace(/[._]/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Openship signs the raw body: X-Openship-Signature-256: sha256=<hex hmac-sha256>
async function signed(secret: string, raw: string, header: string | null): Promise<boolean> {
  if (!header) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(raw));
  const hex = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const expected = "sha256=" + hex;
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") return new Response("openship ntfy relay: signed POST only\n", { status: 405 });
    const raw = await request.text();
    if (!(await signed(env.OPENSHIP_HMAC, raw, request.headers.get("x-openship-signature-256")))) {
      return new Response("bad signature\n", { status: 401 });
    }
    let body: OpenshipEvent | null;
    try {
      body = JSON.parse(raw) as OpenshipEvent | null;
    } catch {
      return new Response("invalid json\n", { status: 400 });
    }
    const p = body?.payload ?? {};
    const cat = body?.category || "openship";
    const alert = ALERT.test(cat);
    const title = humanize(cat) + (p.projectName ? " \u00b7 " + p.projectName : "");
    const lines: string[] = [];
    if (p.message) lines.push(String(p.message));
    if (p.serviceName && !String(p.message || "").includes(p.serviceName)) lines.push("service: " + p.serviceName);
    if (p.kind) lines.push("state: " + p.kind);
    if (p.url) lines.push(String(p.url));
    const message = lines.join("\n") || JSON.stringify(p).slice(0, 400);
    const out = {
      topic: env.NTFY_TOPIC,
      title: title.slice(0, 120),
      message: message.slice(0, 1500),
      priority: alert ? 4 : 3,
      tags: [alert ? "warning" : "information_source"],
      ...(typeof p.url === "string" && /^https?:\/\//.test(p.url) ? { click: p.url } : {}),
    };
    const res = await fetch(env.NTFY_BASE_URL + "/", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + (env.NTFY_TOKEN || "") },
      body: JSON.stringify(out),
    });
    return new Response(JSON.stringify({ ok: res.ok, status: res.status }), {
      status: res.ok ? 200 : 502,
      headers: { "content-type": "application/json" },
    });
  },
};

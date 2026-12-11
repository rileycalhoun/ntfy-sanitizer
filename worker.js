const NTFY = "https://ntfy.calhounhosting.com";
const TOPIC = "openship-alerts";
const ALERT = /(failed|failure|down|unreachable|crash|unhealthy|expiring|expired)/i;
const enc = new TextEncoder();

function humanize(cat) {
  const s = String(cat || "openship").replace(/[._]/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Openship signs the raw body: X-Openship-Signature-256: sha256=<hex hmac-sha256>
async function signed(secret, raw, header) {
  if (!header) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(raw));
  const hex = Array.from(new Uint8Array(mac)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  const expected = "sha256=" + hex;
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("openship ntfy relay: signed POST only\n", { status: 405 });
    const raw = await request.text();
    if (!(await signed(env.OPENSHIP_HMAC, raw, request.headers.get("x-openship-signature-256")))) {
      return new Response("bad signature\n", { status: 401 });
    }
    let body;
    try { body = JSON.parse(raw); } catch (e) { return new Response("invalid json\n", { status: 400 }); }
    const p = (body && body.payload) || {};
    const cat = (body && body.category) || "openship";
    const alert = ALERT.test(cat);
    const title = humanize(cat) + (p.projectName ? " \u00b7 " + p.projectName : "");
    const lines = [];
    if (p.message) lines.push(String(p.message));
    if (p.serviceName && !String(p.message || "").includes(p.serviceName)) lines.push("service: " + p.serviceName);
    if (p.kind) lines.push("state: " + p.kind);
    if (p.url) lines.push(String(p.url));
    const message = lines.join("\n") || JSON.stringify(p).slice(0, 400);
    const out = {
      topic: TOPIC,
      title: title.slice(0, 120),
      message: message.slice(0, 1500),
      priority: alert ? 4 : 3,
      tags: [alert ? "warning" : "information_source"],
    };
    if (typeof p.url === "string" && /^https?:\/\//.test(p.url)) out.click = p.url;
    const res = await fetch(NTFY + "/", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + (env.NTFY_TOKEN || "") },
      body: JSON.stringify(out),
    });
    const text = await res.text();
    return new Response(JSON.stringify({ ok: res.ok, status: res.status }), { status: res.ok ? 200 : 502, headers: { "content-type": "application/json" } });
  },
};

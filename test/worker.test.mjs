import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../worker.ts";

const HMAC = "test-hmac-secret";
const TOKEN = "tk_test";
const env = {
  OPENSHIP_HMAC: HMAC,
  NTFY_TOKEN: TOKEN,
  NTFY_BASE_URL: "https://ntfy.calhounhosting.com",
  NTFY_TOPIC: "openship-alerts",
};
const sign = (body) => "sha256=" + createHmac("sha256", HMAC).update(body).digest("hex");

function request(body, { method = "POST", signature = true } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body ?? {});
  const headers = { "content-type": "application/json" };
  if (signature && method !== "GET") headers["x-openship-signature-256"] = sign(raw);
  return new Request("https://ntfy-sanitize.calhounhosting.com/", { method, headers, body: method === "GET" ? undefined : raw });
}

function mockFetch(response = new Response("ok", { status: 200 })) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  return calls;
}

test("rejects non-POST", async () => {
  const res = await worker.fetch(request(undefined, { method: "GET" }), env);
  assert.equal(res.status, 405);
});

test("rejects missing signature", async () => {
  const res = await worker.fetch(request({ category: "x" }, { signature: false }), env);
  assert.equal(res.status, 401);
});

test("rejects bad signature", async () => {
  const req = request({ category: "x" });
  req.headers.set("x-openship-signature-256", "sha256=deadbeef");
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 401);
});

test("forwards alerts to ntfy with priority 4", async () => {
  const calls = mockFetch();
  const body = { category: "deployment.failed", payload: { message: "boom", projectName: "site", url: "https://example.com" } };
  const res = await worker.fetch(request(body), env);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ntfy.calhounhosting.com/");
  assert.equal(calls[0].init.headers.authorization, "Bearer " + TOKEN);
  const out = JSON.parse(calls[0].init.body);
  assert.equal(out.topic, "openship-alerts");
  assert.equal(out.priority, 4);
  assert.equal(out.click, "https://example.com");
  assert.match(out.title, /Deployment failed/);
  assert.match(out.message, /boom/);
});

test("uses priority 3 for non-alert categories", async () => {
  const calls = mockFetch();
  const res = await worker.fetch(request({ category: "deployment.started", payload: {} }), env);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(calls[0].init.body).priority, 3);
});

test("rejects invalid JSON after a valid signature", async () => {
  const calls = mockFetch();
  const res = await worker.fetch(request("not json"), env);
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});

test("returns 502 when ntfy rejects the message", async () => {
  mockFetch(new Response("nope", { status: 500 }));
  const res = await worker.fetch(request({ category: "x", payload: {} }), env);
  assert.equal(res.status, 502);
});
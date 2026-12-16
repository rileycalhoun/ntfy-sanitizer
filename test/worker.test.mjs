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
const byteLength = (value) => new TextEncoder().encode(value).length;

function request(body, { method = "POST", signature = true } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body ?? {});
  const headers = { "content-type": "application/json" };
  if (signature && method !== "GET") headers["x-openship-signature-256"] = sign(raw);
  return new Request("https://ntfy-sanitize.calhounhosting.com/", {
    method,
    headers,
    body: method === "GET" ? undefined : raw,
  });
}

function mockFetch(response = new Response("ok", { status: 200 })) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  return calls;
}

const notificationFrom = (calls) => JSON.parse(calls[0].init.body);

// Guarantees no test touches the network and none inherits a previous stub. A test
// that forgets to mock still gets a 502, because the worker maps a fetch failure to a
// status, so the isolation is real but the failure message is only as loud as that.
test.beforeEach(() => {
  globalThis.fetch = async () => {
    throw new Error("unmocked fetch");
  };
});

test("rejects non-POST", async () => {
  const response = await worker.fetch(request(undefined, { method: "GET" }), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("rejects missing signature", async () => {
  const response = await worker.fetch(request({ category: "x" }, { signature: false }), env);
  assert.equal(response.status, 401);
});

test("rejects a signature of the wrong length", async () => {
  const signedRequest = request({ category: "x" });
  signedRequest.headers.set("x-openship-signature-256", "sha256=deadbeef");
  const response = await worker.fetch(signedRequest, env);
  assert.equal(response.status, 401);
});

test("rejects a same-length signature with one wrong character", async () => {
  const raw = JSON.stringify({ category: "x" });
  const valid = sign(raw);
  const tampered = valid.slice(0, -1) + (valid.endsWith("0") ? "1" : "0");
  const signedRequest = request({ category: "x" });
  signedRequest.headers.set("x-openship-signature-256", tampered);
  const response = await worker.fetch(signedRequest, env);
  assert.equal(response.status, 401);
});

test("verifies the signature over the raw bytes, including a BOM", async () => {
  const calls = mockFetch();
  const response = await worker.fetch(request("\uFEFF" + JSON.stringify({ category: "x" })), env);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
});

test("rejects an oversized body before the signature is checked", async () => {
  const unsigned = request(JSON.stringify({ blob: "x".repeat(70000) }), { signature: false });
  const response = await worker.fetch(unsigned, env);
  assert.equal(response.status, 413);
});

test("rejects an oversized streamed body without a content length", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(70000)));
      controller.close();
    },
  });
  const streamed = new Request("https://ntfy-sanitize.calhounhosting.com/", {
    method: "POST",
    body,
    duplex: "half",
  });
  const response = await worker.fetch(streamed, env);
  assert.equal(response.status, 413);
});

test("rejects an oversized declared length before reading the body", async () => {
  const signedRequest = request({ category: "x" });
  signedRequest.headers.set("content-length", "999999");
  const response = await worker.fetch(signedRequest, env);
  assert.equal(response.status, 413);
});

test("fails closed when the token is missing", async () => {
  const calls = mockFetch();
  const response = await worker.fetch(request({ category: "x" }), { ...env, NTFY_TOKEN: "" });
  assert.equal(response.status, 500);
  assert.equal(calls.length, 0);
});

for (const key of ["OPENSHIP_HMAC", "NTFY_BASE_URL", "NTFY_TOPIC"]) {
  test(`fails closed when ${key} is missing`, async () => {
    const calls = mockFetch();
    const response = await worker.fetch(request({ category: "x" }), { ...env, [key]: "" });
    assert.equal(response.status, 500);
    assert.equal(calls.length, 0);
  });
}

test("rejects invalid JSON after a valid signature", async () => {
  const calls = mockFetch();
  const response = await worker.fetch(request("not json"), env);
  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
});

test("forwards alerts to ntfy with priority 4", async () => {
  const calls = mockFetch();
  const body = {
    category: "deployment.failed",
    payload: { message: "boom", projectName: "site", url: "https://example.com" },
  };
  const response = await worker.fetch(request(body), env);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ntfy.calhounhosting.com/");
  assert.equal(calls[0].init.headers.authorization, "Bearer " + TOKEN);
  const notification = notificationFrom(calls);
  assert.equal(notification.topic, "openship-alerts");
  assert.equal(notification.priority, 4);
  assert.equal(notification.click, "https://example.com");
  assert.equal(notification.title, "Deployment failed \u00b7 site");
  assert.match(notification.message, /boom/);
});

test("strips a trailing slash from the base URL", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "x" }), { ...env, NTFY_BASE_URL: "https://ntfy.example/" });
  assert.equal(calls[0].url, "https://ntfy.example/");
});

test("passes an abort signal to the ntfy request", async () => {
  let signal;
  globalThis.fetch = async (_url, init) => {
    signal = init.signal;
    return new Response("ok");
  };
  await worker.fetch(request({ category: "x" }), env);
  assert.ok(signal);
});

test("uses priority 3 for non-alert categories", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "deployment.started", payload: {} }), env);
  assert.equal(notificationFrom(calls).priority, 3);
});

test("does not treat a category containing 'down' as an alert", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "download.completed", payload: {} }), env);
  assert.equal(notificationFrom(calls).priority, 3);
});

test("defaults a non-string category instead of throwing", async () => {
  const calls = mockFetch();
  const response = await worker.fetch(request({ category: 123, payload: {} }), env);
  assert.equal(response.status, 200);
  const notification = notificationFrom(calls);
  assert.equal(notification.title, "Openship");
  assert.equal(notification.priority, 3);
});

test("defaults a missing category to openship", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ payload: {} }), env);
  assert.equal(notificationFrom(calls).title, "Openship");
});

test("does not repeat a service name already in the message", async () => {
  const calls = mockFetch();
  await worker.fetch(
    request({ category: "service.down", payload: { message: "svc-x is down", serviceName: "svc-x" } }),
    env,
  );
  assert.doesNotMatch(notificationFrom(calls).message, /service: svc-x/);
});

test("reports the kind as a state line", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "service.down", payload: { kind: "degraded" } }), env);
  assert.match(notificationFrom(calls).message, /state: degraded/);
});

test("uses a generic message when no summary fields are present", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "mystery", payload: {} }), env);
  assert.equal(notificationFrom(calls).message, "Notification received.");
});

test("does not expose unknown payload fields in notifications or logs", async () => {
  const calls = mockFetch();
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(line);
  try {
    await worker.fetch(request({ category: "mystery", payload: { privateData: "synthetic-private-value" } }), env);
  } finally {
    console.log = originalLog;
  }
  assert.equal(notificationFrom(calls).message, "Notification received.");
  assert.doesNotMatch(lines.join("\n"), /synthetic-private-value|privateData/);
});

test("uses the backup failure reason and redacts it in logs", async () => {
  const calls = mockFetch();
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(line);
  try {
    await worker.fetch(
      request({
        category: "backup.failed",
        payload: { errorMessage: "Backup failed: synthetic-unlabelled-value", secret: "synthetic-secret" },
      }),
      env,
    );
  } finally {
    console.log = originalLog;
  }
  const notification = notificationFrom(calls);
  assert.equal(notification.message, "Backup failed: synthetic-unlabelled-value");
  assert.equal(notification.priority, 4);
  assert.deepEqual(notification.tags, ["warning"]);
  assert.doesNotMatch(lines.join("\n"), /synthetic-unlabelled-value|synthetic-secret/);
  assert.equal(JSON.parse(lines[0]).input.payload.errorMessage, "[redacted]");
  assert.equal(JSON.parse(lines[0]).output.message, "[redacted]");
});

test("prefers an explicit message over a backup error and ignores errors on other categories", async () => {
  const calls = mockFetch();
  await worker.fetch(
    request({ category: "backup.failed", payload: { message: "Summary", errorMessage: "Detail" } }),
    env,
  );
  await worker.fetch(request({ category: "other", payload: { errorMessage: "Detail" } }), env);
  assert.equal(JSON.parse(calls[0].init.body).message, "Summary");
  assert.equal(JSON.parse(calls[1].init.body).message, "Notification received.");
});

test("uses a nonempty backup error when the message is empty", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "backup.failed", payload: { message: "", errorMessage: "Failed" } }), env);
  await worker.fetch(request({ category: "backup.failed", payload: { errorMessage: "" } }), env);
  assert.equal(JSON.parse(calls[0].init.body).message, "Failed");
  assert.equal(JSON.parse(calls[1].init.body).message, "Notification received.");
});

test("distinguishes backup policies without logging their identifiers", async () => {
  const calls = mockFetch();
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(line);
  const policies = ["bkp_11111111-1111-4111-8111-111111111111", "bkp_11111111-2222-4222-8222-222222222222"];
  try {
    for (const policyId of policies) {
      await worker.fetch(request({ category: "backup.failed", payload: { policyId, errorMessage: "Failed" } }), env);
    }
    await worker.fetch(
      request({ category: "backup.failed", payload: { policyId: policies[0], message: "Summary" } }),
      env,
    );
    await worker.fetch(request({ category: "backup.failed", payload: { policyId: policies[0] } }), env);
  } finally {
    console.log = originalLog;
  }
  assert.equal(JSON.parse(calls[0].init.body).message, `policy: ${policies[0]}\nFailed`);
  assert.equal(JSON.parse(calls[1].init.body).message, `policy: ${policies[1]}\nFailed`);
  assert.equal(JSON.parse(calls[2].init.body).message, `policy: ${policies[0]}\nSummary`);
  assert.equal(JSON.parse(calls[3].init.body).message, `policy: ${policies[0]}`);
  for (const line of lines) {
    assert.doesNotMatch(line, /bkp_11111111/);
    assert.equal(JSON.parse(line).input.payload.policyId, "[redacted]");
    assert.equal(JSON.parse(line).output.message, "[redacted]");
  }
});

test("ignores missing and malformed policy identifiers", async () => {
  const calls = mockFetch();
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(line);
  try {
    for (const policyId of [
      undefined,
      null,
      42,
      { toString: null },
      "synthetic-secret",
      "bkp_11111111",
      "bkp_11111111-1111-4111-8111-111111111111\n",
    ]) {
      await worker.fetch(request({ category: "backup.failed", payload: { policyId } }), env);
    }
    await worker.fetch(
      request({ category: "service.down", payload: { policyId: "bkp_11111111-1111-4111-8111-111111111111" } }),
      env,
    );
  } finally {
    console.log = originalLog;
  }
  for (const call of calls) assert.equal(JSON.parse(call.init.body).message, "Notification received.");
  assert.doesNotMatch(lines.join("\n"), /synthetic-secret|bkp_11111111/);
});

test("keeps the policy identifier when a backup error exceeds the message budget", async () => {
  const calls = mockFetch();
  await worker.fetch(
    request({
      category: "backup.failed",
      payload: { policyId: "bkp_11111111-1111-4111-8111-111111111111", errorMessage: "x".repeat(5000) },
    }),
    env,
  );
  const { message } = notificationFrom(calls);
  assert.ok(message.startsWith("policy: bkp_11111111-1111-4111-8111-111111111111\n"));
  assert.equal(byteLength(message), 1500);
});

test("ignores malformed summary fields without serializing them", async () => {
  const calls = mockFetch();
  const malformed = { toString: null, secret: "synthetic-private-value" };
  const response = await worker.fetch(
    request({
      category: "backup.failed",
      payload: {
        message: malformed,
        projectName: malformed,
        serviceName: malformed,
        kind: malformed,
        url: malformed,
        errorMessage: malformed,
      },
    }),
    env,
  );
  assert.equal(response.status, 200);
  assert.equal(notificationFrom(calls).title, "Backup failed");
  assert.equal(notificationFrom(calls).message, "Notification received.");
  assert.equal(notificationFrom(calls).click, undefined);
});

test("handles non-object payloads without exposing them", async () => {
  const calls = mockFetch();
  for (const payload of [null, true, 123, "synthetic-private-value", []]) {
    assert.equal((await worker.fetch(request({ category: "backup.failed", payload }), env)).status, 200);
  }
  for (const call of calls) assert.equal(JSON.parse(call.init.body).message, "Notification received.");
});

test("caps a multi-byte title at the byte limit", async () => {
  const calls = mockFetch();
  await worker.fetch(
    request({ category: "deployment.failed", payload: { projectName: "\u{1F600}".repeat(100) } }),
    env,
  );
  const { title } = notificationFrom(calls);
  assert.ok(byteLength(title) <= 120, "within the byte budget");
  assert.doesNotMatch(title, /[\uD800-\uDBFF]$/, "no lone high surrogate");
});

test("caps a long ASCII message at the byte limit", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "x", payload: { message: "x".repeat(5000) } }), env);
  assert.equal(byteLength(notificationFrom(calls).message), 1500);
});

test("caps a multi-byte message without splitting a character", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "x", payload: { message: "a" + "\u{1F600}".repeat(1000) } }), env);
  const { message } = notificationFrom(calls);
  assert.ok(byteLength(message) <= 1500, "within the byte budget");
  assert.doesNotMatch(message, /\uFFFD/u);
  assert.doesNotMatch(message, /[\uD800-\uDBFF]$/, "no lone high surrogate");
});

test("omits click for a non-http url", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "x", payload: { url: "javascript:alert(1)" } }), env);
  assert.equal(notificationFrom(calls).click, undefined);
});

test("drops a click URL longer than the click budget", async () => {
  const calls = mockFetch();
  await worker.fetch(request({ category: "x", payload: { url: "https://example.com/" + "a".repeat(5000) } }), env);
  assert.equal(notificationFrom(calls).click, undefined);
});

test("returns 502 when ntfy rejects the message", async () => {
  mockFetch(new Response("nope", { status: 500 }));
  const response = await worker.fetch(request({ category: "x", payload: {} }), env);
  assert.equal(response.status, 502);
});

test("returns 502 when ntfy is unreachable", async () => {
  const response = await worker.fetch(request({ category: "x", payload: {} }), env);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, status: 502 });
});

test("logs a redacted input/output pair for a relayed request", async () => {
  const calls = mockFetch();
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(line);
  try {
    await worker.fetch(
      request({
        category: "deployment.failed",
        payload: {
          message: "deploy failed for token=super-secret",
          projectName: "site",
          url: "https://example.com/hook?token=super-secret&run=42",
          password: "hunter2",
        },
      }),
      env,
    );
  } finally {
    console.log = originalLog;
  }
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.doesNotMatch(line, /super-secret|hunter2/);
  assert.ok(!line.includes(HMAC), "no HMAC in the log");
  assert.ok(!line.includes(TOKEN), "no token in the log");
  const logged = JSON.parse(line);
  assert.equal(logged.event, "sanitizer.request");
  assert.equal(logged.status, 200);
  assert.equal(logged.input.category, "deployment.failed");
  assert.equal(logged.input.payload.projectName, "site");
  assert.equal(logged.input.payload.password, undefined, "unknown keys are not logged");
  assert.match(logged.input.payload.message, /\[redacted\]/);
  assert.equal(logged.output.title, "Deployment failed \u00b7 site");
  assert.equal(logged.output.priority, 4);
  assert.match(logged.output.message, /\[redacted\]/);
  assert.equal(logged.output.click, "https://example.com/hook?token=[redacted]&run=42");
  assert.equal(notificationFrom(calls).click, "https://example.com/hook?token=super-secret&run=42");
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { URL } from "node:url";
import worker from "../worker.ts";

// The eight backup inputs contain only the complete prefix of truncated logged output.
const cases = JSON.parse(await readFile(new URL("./sanitizer-log.json", import.meta.url), "utf8"));
assert.equal(cases.length, 14);
assert.equal(cases.filter((entry) => entry.partialPayload).length, 8);

for (const [index, entry] of cases.entries()) {
  assert.ok(Number.isSafeInteger(entry.timestamp));
  test(`replays retained record ${index + 1}: ${new Date(entry.timestamp).toISOString()} ${entry.input.category}${entry.partialPayload ? " (partial payload)" : ""}`, async (t) => {
    const env = {
      OPENSHIP_HMAC: "test-hmac-secret",
      NTFY_TOKEN: "test-token",
      NTFY_BASE_URL: "https://ntfy.example",
      NTFY_TOPIC: "test",
    };
    let notification;
    t.mock.method(globalThis, "fetch", async (_url, options) => {
      notification = JSON.parse(options.body);
      return new Response(null, { status: entry.upstreamStatus });
    });
    t.mock.method(console, "log", () => {});
    const body = JSON.stringify(entry.input);
    const signature = createHmac("sha256", env.OPENSHIP_HMAC).update(body).digest("hex");
    const response = await worker.fetch(
      new Request("https://relay.example/", {
        method: "POST",
        headers: { "x-openship-signature-256": `sha256=${signature}` },
        body,
      }),
      env,
    );
    assert.equal(response.status, entry.status);
    assert.deepEqual(await response.json(), { ok: entry.status === 200, status: entry.upstreamStatus });
    assert.equal(notification.title, entry.output.title);
    assert.equal(notification.priority, entry.output.priority);
    assert.deepEqual(notification.tags, entry.output.tags);
    if (entry.partialPayload) {
      assert.ok(entry.output.message.endsWith(',"destinationId":'));
      const prefix = entry.output.message.slice(0, -',"destinationId":'.length);
      assert.deepEqual(JSON.parse(prefix + "}"), entry.input.payload);
      assert.equal(
        notification.message,
        `policy: ${entry.input.payload.policyId}\n${entry.input.payload.errorMessage}`,
      );
      assert.doesNotMatch(notification.message, /policyId|resourceId/);
    } else {
      assert.equal(notification.message, entry.output.message);
      assert.equal(notification.click, entry.output.click);
    }
  });
}

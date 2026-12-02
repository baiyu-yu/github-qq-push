const { test } = require("node:test");
const assert = require("node:assert");
const { withRetry, retryDelay, RetryExhaustedError } = require("../dist/retry");

test("withRetry returns the first success without retrying", async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls++;
    return "ok";
  }, { attempts: 3, baseDelayMs: 0 });
  assert.equal(result, "ok");
  assert.equal(calls, 1);
});

test("withRetry retries a transient failure and then succeeds", async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls++;
    if (calls < 3) throw new Error("boom");
    return calls;
  }, { attempts: 3, baseDelayMs: 0, label: "transient" });
  assert.equal(result, 3);
  assert.equal(calls, 3);
});

test("withRetry stops at the attempt cap and never loops forever", async () => {
  let calls = 0;
  await assert.rejects(
    () => withRetry(async () => {
      calls++;
      throw new Error("permanent failure");
    }, { attempts: 4, baseDelayMs: 0, label: "permanent" }),
    (error) => {
      assert.ok(error instanceof RetryExhaustedError);
      assert.equal(error.attempts, 4);
      assert.match(error.message, /permanent failed after 4 attempt/);
      assert.match(error.message, /permanent failure/);
      return true;
    }
  );
  assert.equal(calls, 4);
});

test("retryDelay grows exponentially and stays under the cap", () => {
  assert.equal(retryDelay(1, 500, 4000), 500);
  assert.equal(retryDelay(2, 500, 4000), 1000);
  assert.equal(retryDelay(3, 500, 4000), 2000);
  assert.equal(retryDelay(6, 500, 4000), 4000);
  assert.equal(retryDelay(1, 0, 0), 0);
});

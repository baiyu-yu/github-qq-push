const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const { escapeHtml, sanitizeTextForCq, formatShanghaiTime } = require("../dist/utils");

test("escapeHtml escapes HTML special characters", () => {
  assert.equal(
    escapeHtml(`<script>alert("x'&")</script>`),
    `&lt;script&gt;alert(&quot;x&#039;&amp;&quot;)&lt;/script&gt;`
  );
  assert.equal(escapeHtml(null), "");
});

test("sanitizeTextForCq neutralizes CQ codes", () => {
  assert.equal(
    sanitizeTextForCq("hello [CQ:image,file=x] world"),
    "hello ［CQ:image,file=x] world"
  );
  assert.equal(
    sanitizeTextForCq("[cq:at,qq=1]"),
    "［CQ:at,qq=1]"
  );
  assert.equal(sanitizeTextForCq("plain text"), "plain text");
});

test("formatShanghaiTime accepts strings, epoch milliseconds and Date objects", () => {
  const instant = "2024-12-31T16:05:09.999Z";
  for (const date of [instant, Date.parse(instant), new Date(instant)]) {
    assert.equal(formatShanghaiTime(date), "2025-01-01 00:05:09");
  }
  assert.equal(formatShanghaiTime("2025-01-01T00:05:09+08:00"), "2025-01-01 00:05:09");
  assert.equal(formatShanghaiTime(0), "1970-01-01 08:00:00");
});

for (const timeZone of ["UTC", "America/Los_Angeles", "Asia/Tokyo"]) {
  test(`Shanghai display times and logs are independent of system TZ=${timeZone}`, () => {
    const result = spawnSync(process.execPath, ["-e", `
      const assert = require("node:assert");
      const originalTimeZone = process.env.TZ;
      assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, originalTimeZone);
      const NativeDate = Date;
      const fixedNow = NativeDate.parse("2024-12-31T16:05:09Z");
      global.Date = class extends NativeDate {
        constructor(...args) {
          super(...(args.length ? args : [fixedNow]));
        }
      };
      const { formatShanghaiTime } = require(${JSON.stringify(require.resolve("../dist/utils"))});
      const { addLog, getLogs } = require(${JSON.stringify(require.resolve("../dist/logger"))});
      const dates = [
        "2024-12-31T16:05:09Z",
        NativeDate.parse("2024-12-31T16:05:09Z"),
        new Date("2024-12-31T16:05:09Z"),
        "2024-02-28T16:00:00Z",
        "2025-06-30T16:01:02Z",
        "2024-12-31T15:59:59Z",
      ];
      for (const level of ["DEBUG", "INFO", "WARN", "ERROR"]) {
        addLog(level, "Shanghai timestamp", { ok: true });
      }
      assert.equal(process.env.TZ, originalTimeZone);
      process.stdout.write(JSON.stringify({
        times: dates.map(formatShanghaiTime),
        current: formatShanghaiTime(),
        undefinedTime: formatShanghaiTime(undefined),
        logs: getLogs(),
      }));
    `], {
      env: { ...process.env, TZ: timeZone },
      encoding: "utf8",
      timeout: 10000,
    });

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.times, [
      "2025-01-01 00:05:09",
      "2025-01-01 00:05:09",
      "2025-01-01 00:05:09",
      "2024-02-29 00:00:00",
      "2025-07-01 00:01:02",
      "2024-12-31 23:59:59",
    ]);
    assert.equal(output.current, "2025-01-01 00:05:09");
    assert.equal(output.undefinedTime, output.current);
    assert.deepEqual(output.logs, ["DEBUG", "INFO", "WARN", "ERROR"].map((level) => ({
      timestamp: output.current,
      level,
      message: 'Shanghai timestamp {"ok":true}',
    })));
  });
}

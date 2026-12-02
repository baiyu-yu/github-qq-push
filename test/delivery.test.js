const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

let tmpDir;
let originalCwd;

before(() => {
  originalCwd = process.cwd();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ghqq-delivery-test-"));
  process.chdir(tmpDir);
  fs.writeFileSync(
    path.join(tmpDir, "config.json"),
    JSON.stringify(
      {
        bots: [],
        github: { webhook_port: 7890, access_tokens: [] },
        webui: { username: "admin", password: "" },
        subscriptions: [],
      },
      null,
      2
    )
  );

  // Stub the renderer so tests never launch Chromium.
  const rendererPath = require.resolve("../dist/renderer");
  require.cache[rendererPath] = {
    id: rendererPath,
    filename: rendererPath,
    loaded: true,
    exports: {
      renderTemplate: async () => "QUJD",
      markdownToHtml: (md) => String(md || ""),
    },
  };
});

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function onebotConfig(id) {
  return {
    id,
    name: id,
    protocol: "onebot",
    enabled: true,
    onebot: { ws_url: "ws://127.0.0.1:9", access_token: "", command_prefix: "/", masters: [] },
  };
}

function managerWithBot(ids) {
  const configMod = require("../dist/config");
  configMod.loadConfig();
  const { BotManager, DELIVERY_RETRY } = require("../dist/bot/manager");
  // Keep the retry policy bounded but instant in tests.
  DELIVERY_RETRY.baseDelayMs = 0;
  DELIVERY_RETRY.maxDelayMs = 0;
  return new BotManager(ids.map(onebotConfig));
}

test("deliverToTargets keeps sending after a target fails and reports it", async () => {
  const { deliverToTargets } = require("../dist/handlers/delivery");
  const delivered = [];
  const targets = [
    { type: "group", id: "1" },
    { type: "group", id: "2" },
  ];

  await assert.rejects(
    () => deliverToTargets({}, targets, async (_bot, target) => {
      if (target.id === "1") throw new Error("target 1 is down");
      delivered.push(target.id);
    }, "Test"),
    /Failed to deliver to 1\/2 target/
  );
  assert.deepEqual(delivered, ["2"]);
});

test("a flaky bot is retried and the delivery still succeeds", async () => {
  const manager = managerWithBot(["b1"]);
  const bot = manager.getBot("b1");
  let calls = 0;
  bot.sendImageToTarget = async () => {
    calls++;
    if (calls < 3) throw new Error("temporary disconnect");
  };

  await manager.sendImageToTarget({ type: "group", id: "100" }, "IMG");
  assert.equal(calls, 3);
});

test("a permanently failing bot stops after the bounded attempt count", async () => {
  const { DELIVERY_RETRY } = require("../dist/bot/manager");
  const manager = managerWithBot(["b1"]);
  const bot = manager.getBot("b1");
  let calls = 0;
  bot.sendImageToTarget = async () => {
    calls++;
    throw new Error("bot is dead");
  };

  await assert.rejects(() => manager.sendImageToTarget({ type: "group", id: "100" }, "IMG"), /Failed to send/);
  assert.equal(calls, DELIVERY_RETRY.attempts);
});

test("one failing bot does not block a healthy bot in a broadcast", async () => {
  const manager = managerWithBot(["broken", "healthy"]);
  const broken = manager.getBot("broken");
  const healthy = manager.getBot("healthy");
  let brokenCalls = 0;
  const healthySends = [];

  broken.sendTextToTarget = async () => {
    brokenCalls++;
    throw new Error("broken bot");
  };
  healthy.sendTextToTarget = async (target, text) => {
    healthySends.push({ target, text });
  };

  await assert.rejects(() => manager.sendTextToTarget({ type: "group", id: "9999" }, "hello"), /Failed to send/);
  assert.deepEqual(healthySends.map((send) => send.text), ["hello"]);
  assert.ok(brokenCalls > 0);
});

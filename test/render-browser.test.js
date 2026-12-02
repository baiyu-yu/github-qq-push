const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const enabled = process.env.RUN_BROWSER_TESTS === "1";

test("real Chromium rendering waits for resources and preserves cache and height limits", { skip: !enabled, timeout: 90000 }, async (t) => {
  const root = path.resolve(__dirname, "..");
  const cwd = process.cwd();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ghqq-render-browser-"));
  const previewDir = process.env.RENDER_PREVIEW_DIR;
  fs.mkdirSync(path.join(temp, "src", "renderer"), { recursive: true });
  fs.cpSync(path.join(root, "src", "renderer", "templates"), path.join(temp, "src", "renderer", "templates"), { recursive: true });
  if (previewDir) fs.mkdirSync(previewDir, { recursive: true });
  const renderConfig = { image_quality: 90, max_height: 8000, theme: "dark", concurrency: 2, max_queue_size: 50, max_screenshot_height: 30000 };
  const configPath = require.resolve("../dist/config");
  const originalConfigModule = require.cache[configPath];
  require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: { getConfig: () => ({ render: renderConfig }) } };
  const puppeteer = require("puppeteer");
  // puppeteer ships a transpiled ES module: the renderer calls
  // `puppeteer.default.launch`, so the module-level export alone is not enough.
  const launchTargets = [puppeteer, puppeteer.default].filter(
    (target) => target && typeof target.launch === "function"
  );
  const originalLaunches = launchTargets.map((target) => target.launch);
  const originalFetch = global.fetch;
  let launches = 0;
  let screenshots = [];
  const stubLaunch = async (...args) => {
    launches++;
    const browser = await originalLaunches[0].apply(puppeteer, args);
    const newPage = browser.newPage.bind(browser);
    browser.newPage = async () => {
      const page = await newPage();
      const screenshot = page.screenshot.bind(page);
      page.screenshot = async (options) => {
        screenshots.push({
          options,
          state: await page.evaluate(() => ({
            images: Array.from(document.images, (img) => ({ complete: img.complete, width: img.naturalWidth, src: img.src })),
            mermaidCount: document.querySelectorAll(".mermaid svg").length,
            text: document.body.innerText,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          })),
        });
        return screenshot(options);
      };
      return page;
    };
    return browser;
  };
  for (const target of launchTargets) target.launch = stubLaunch;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9yoAAAAASUVORK5CYII=", "base64");
  const timers = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === "/slow.png") {
      const timer = setTimeout(() => {
        timers.delete(timer);
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(png);
      }, 3500);
      timers.add(timer);
    } else if (req.url === "/never.png") {
      req.on("close", () => res.destroy());
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fixtureUrl = `http://127.0.0.1:${server.address().port}`;
  const data = {
    repoFullName: "owner/repo", title: "上海时间与完整图片渲染", number: 42,
    badgeClass: "badge-issue-open", eventLabel: "Issue Opened", authorName: "octocat",
    actionText: "创建了 Issue", timestamp: "2026-12-02 08:00:00",
    avatarUrl: `data:image/png;base64,${png.toString("base64")}`, comments: 0, reactions: 0,
  };
  process.chdir(temp);
  let renderer = require("../dist/renderer");
  const savePreview = (name, base64) => {
    if (previewDir) fs.writeFileSync(path.join(previewDir, `${name}.jpg`), Buffer.from(base64, "base64"));
  };
  try {
    await t.test("concurrent init launches only one browser", async () => {
      await Promise.all([renderer.initRenderer(), renderer.initRenderer()]);
      assert.equal(launches, 1);
    });
    await t.test("waits beyond the old 3s deadline and renders Mermaid", async () => {
      const start = Date.now();
      const bodyHtml = renderer.markdownToHtml(`第一行\n第二行\n\n![slow](${fixtureUrl}/slow.png)\n\n\`\`\`mermaid\nflowchart TD\nA[开始] --> B[完成]\n\`\`\``);
      const image = await renderer.renderTemplate("issue", { ...data, bodyHtml });
      assert.ok(Date.now() - start >= 3500);
      const { state } = screenshots.at(-1);
      assert.ok(state.images.every((img) => img.complete && img.width > 0));
      assert.equal(state.mermaidCount, 1);
      assert.equal(state.timezone, "Asia/Shanghai");
      assert.match(state.text, /第一行\n第二行/);
      assert.match(state.text, /2026-12-02 08:00:00/);
      savePreview("issue-mermaid", image);
    });
    await t.test("avatar is cached once and reused without network", async () => {
      let fetches = 0;
      global.fetch = async () => {
        fetches++;
        return new Response(png, { headers: { "Content-Type": "image/png" } });
      };
      const avatarUrl = "https://avatars.githubusercontent.com/cache-fixture?size=80";
      await renderer.renderTemplate("issue", { ...data, avatarUrl, bodyHtml: "缓存验证" });
      await renderer.renderTemplate("issue", { ...data, avatarUrl, bodyHtml: "缓存命中" });
      assert.equal(fetches, 1);
      assert.equal(fs.readdirSync(path.join(temp, "data", "avatars")).length, 1);
      await renderer.closeRenderer();
      delete require.cache[require.resolve("../dist/renderer")];
      renderer = require("../dist/renderer");
      global.fetch = async () => { fetches++; throw new Error("offline"); };
      await renderer.renderTemplate("issue", { ...data, avatarUrl, bodyHtml: "重启后使用磁盘缓存" });
      assert.equal(fetches, 1);
      const cachePath = path.join(temp, "data", "avatars", fs.readdirSync(path.join(temp, "data", "avatars"))[0]);
      fs.utimesSync(cachePath, new Date(0), new Date(0));
      await renderer.closeRenderer();
      delete require.cache[require.resolve("../dist/renderer")];
      renderer = require("../dist/renderer");
      await renderer.renderTemplate("issue", { ...data, avatarUrl, bodyHtml: "过期缓存离线兜底" });
      assert.equal(fetches, 2);
      assert.ok(screenshots.at(-1).state.images.every((img) => img.complete && img.width > 0));
      global.fetch = originalFetch;
    });
    await t.test("broken avatar becomes a decoded local placeholder", async () => {
      const image = await renderer.renderTemplate("issue", { ...data, avatarUrl: `${fixtureUrl}/missing.png`, bodyHtml: "头像失败不依赖第二次 CDN 请求" });
      const avatar = screenshots.at(-1).state.images[0];
      assert.ok(avatar.complete && avatar.width > 0);
      assert.match(avatar.src, /^data:image\/svg\+xml/);
      savePreview("avatar-fallback", image);
    });
    await t.test("broken and timed-out body images never produce screenshots", async () => {
      const count = screenshots.length;
      await assert.rejects(renderer.renderTemplate("issue", { ...data, bodyHtml: `<img src="${fixtureUrl}/missing.png">` }), /Content image failed/);
      await assert.rejects(renderer.renderTemplate("issue", { ...data, bodyHtml: `<img src="${fixtureUrl}/never.png">` }), /timed out; refusing incomplete/);
      assert.equal(screenshots.length, count);
    });
    await t.test("unlimited height respects the cap without a zero-height clip", async () => {
      renderConfig.max_height = 0;
      renderConfig.max_screenshot_height = 600;
      const image = await renderer.renderTemplate("issue", { ...data, bodyHtml: '<div style="height:2000px">长正文</div>' });
      const { options } = screenshots.at(-1);
      assert.equal(options.fullPage, false);
      assert.equal(options.clip.height, 600);
      savePreview("height-cap", image);
      renderConfig.max_height = 8000;
      renderConfig.max_screenshot_height = 30000;
    });
    await t.test("every event template and help produce usable images", async () => {
      for (const template of ["push", "comment", "release", "star", "fork", "help"]) {
        const image = await renderer.renderTemplate(template, {
          ...data, bodyHtml: "模板回归验证", releaseName: "v1.0", tagName: "v1.0",
          senderName: "octocat", pusherName: "octocat", commitCount: 1, branch: "main",
          commitsHtml: '<div class="commit-item"><span class="commit-sha">abcdef0</span><span class="commit-message">完整提交</span></div>',
          repoDescription: "渲染回归测试", forkFullName: "octocat/repo", starCount: 42,
          starsCount: 42, forksCount: 3, language: "TypeScript", prefix: "/", contentHtml: "<p>命令帮助</p>",
        });
        assert.ok(Buffer.from(image, "base64").length > 1000);
        savePreview(template, image);
      }
    });
  } finally {
    await renderer.closeRenderer();
    process.chdir(cwd);
    launchTargets.forEach((target, index) => {
      target.launch = originalLaunches[index];
    });
    global.fetch = originalFetch;
    if (originalConfigModule) require.cache[configPath] = originalConfigModule;
    else delete require.cache[configPath];
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

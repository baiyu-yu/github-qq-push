import puppeteer, { Browser } from "puppeteer";
import * as path from "path";
import * as fs from "fs";
import { createHash } from "crypto";
import { marked } from "marked";
import sanitizeHtml from "sanitize-html";
import { getConfig } from "../config";
import { escapeHtml } from "../utils";

// Configure marked with GFM line breaks and Mermaid diagram detection
marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang }: { text: string; lang?: string }): string | false {
      const isMermaid =
        lang === "mermaid" ||
        /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|gitGraph)\b/i.test(
          text.trim()
        );
      if (isMermaid) {
        return `<pre class="mermaid">${escapeHtml(text.trim())}</pre>\n`;
      }
      return false;
    },
  },
});

let browser: Browser | null = null;
let browserLaunch: Promise<void> | null = null;
let activeRenders = 0;
const AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AVATARS = 256;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const fallbackAvatar = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect width="80" height="80" fill="#30363d"/><circle cx="40" cy="29" r="14" fill="#8b949e"/><path d="M14 76a26 26 0 0 1 52 0" fill="#8b949e"/></svg>').toString("base64")}`;
const avatarCache = new Map<string, { bytes: Buffer; timestamp: number }>();
const avatarLoads = new Map<string, Promise<string>>();

function avatarMime(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString())) return "image/gif";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

async function cachedAvatar(url: string): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fallbackAvatar;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "avatars.githubusercontent.com" || parsed.port || parsed.username || parsed.password) {
    return url;
  }
  const cacheDir = path.resolve(process.cwd(), "data", "avatars");
  const cachePath = path.join(cacheDir, createHash("sha256").update(url).digest("hex"));
  const key = cachePath;
  const toDataUrl = (bytes: Buffer) => `data:${avatarMime(bytes)};base64,${bytes.toString("base64")}`;
  let cached = avatarCache.get(key);
  if (!cached) {
    try {
      const stat = await fs.promises.stat(cachePath);
      if (stat.size <= MAX_AVATAR_BYTES) {
        const bytes = await fs.promises.readFile(cachePath);
        if (avatarMime(bytes)) cached = { bytes, timestamp: stat.mtimeMs };
      }
    } catch {}
  }
  if (cached && Date.now() - cached.timestamp < AVATAR_TTL_MS) {
    avatarCache.set(key, cached);
    if (avatarCache.size > MAX_AVATARS) avatarCache.delete(avatarCache.keys().next().value!);
    return toDataUrl(cached.bytes);
  }
  const pending = avatarLoads.get(key);
  if (pending) return pending;
  const loading = (async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "error" });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > MAX_AVATAR_BYTES) throw new Error("Avatar exceeds size limit");
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const bytes = Buffer.concat(chunks);
      if (!avatarMime(bytes)) throw new Error("Unsupported avatar image format");
      avatarCache.set(key, { bytes, timestamp: Date.now() });
      if (avatarCache.size > MAX_AVATARS) avatarCache.delete(avatarCache.keys().next().value!);
      try {
        await fs.promises.mkdir(cacheDir, { recursive: true });
        await fs.promises.writeFile(cachePath, bytes);
        const files = await fs.promises.readdir(cacheDir);
        const entries = await Promise.all(files.filter((file) => /^[a-f0-9]{64}$/.test(file)).map(async (file) => ({ file, stat: await fs.promises.stat(path.join(cacheDir, file)) })));
        entries.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
        await Promise.all(entries.slice(MAX_AVATARS).map(({ file }) => fs.promises.unlink(path.join(cacheDir, file))));
      } catch (e: any) {
        console.warn("[Renderer] Avatar disk cache unavailable:", e.message);
      }
      return toDataUrl(bytes);
    } catch (e: any) {
      console.warn("[Renderer] Avatar unavailable, using cached image or local placeholder:", e.message);
      return cached ? toDataUrl(cached.bytes) : fallbackAvatar;
    } finally {
      avatarLoads.delete(key);
    }
  })();
  avatarLoads.set(key, loading);
  return loading;
}
const renderQueue: (() => void)[] = [];

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_QUEUE_SIZE = 50;
const DEFAULT_SCREENSHOT_CAP = 30000;
// Even when the user raises max_screenshot_height, never render a single
// screenshot above this hard ceiling (huge pages would otherwise OOM).
const HARD_SCREENSHOT_CAP = 100000;

/**
 * Simple semaphore: cap concurrent Puppeteer page renders so a burst of
 * events cannot spawn unbounded Chromium pages and exhaust memory.
 * If the backlog exceeds the queue cap, fail fast so callers fall back to
 * plain text instead of piling up unbounded memory pressure.
 */
async function withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
  const renderCfg = getConfig().render;
  const concurrency = Math.max(1, renderCfg?.concurrency ?? DEFAULT_CONCURRENCY);
  const maxQueue = Math.max(0, renderCfg?.max_queue_size ?? DEFAULT_QUEUE_SIZE);
  if (activeRenders >= concurrency) {
    if (renderQueue.length >= maxQueue) {
      throw new Error("Render queue is full, falling back to text");
    }
    await new Promise<void>((resolve) => renderQueue.push(resolve));
  } else {
    activeRenders++;
  }
  try {
    return await fn();
  } finally {
    const next = renderQueue.shift();
    if (next) next();
    else activeRenders--;
  }
}

/**
 * Initialize the Puppeteer browser singleton.
 */
export async function initRenderer(): Promise<void> {
  if (browser?.connected) return;
  if (!browserLaunch) {
    browserLaunch = (async () => {
      const launched = await puppeteer.launch({
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      });
      browser = launched;
      launched.on("disconnected", () => {
        if (browser === launched) browser = null;
      });
      console.log("[Renderer] Puppeteer browser launched");
    })();
  }
  try {
    await browserLaunch;
  } finally {
    browserLaunch = null;
  }
}

/**
 * Close the Puppeteer browser.
 */
export async function closeRenderer(): Promise<void> {
  if (browser) {
    await browser.close();
    browser = null;
  }
}

/**
 * Injects data into a raw template HTML string.
 * Replaces {{key}} / {{{key}}} placeholders (case-insensitive).
 * Any template placeholder without a corresponding key in data defaults to "".
 * Content in user data (such as code snippets containing {{foo}}) is preserved.
 */
export function fillTemplate(html: string, data: Record<string, any>): string {
  const dataLookup = new Map<string, any>();
  for (const [k, v] of Object.entries(data)) {
    dataLookup.set(k.toLowerCase(), v);
  }
  return html.replace(/\{\{\{?\s*([a-zA-Z0-9_]+)\s*\}\}\}?/g, (_, key: string) => {
    const val = dataLookup.get(key.toLowerCase());
    return val === undefined || val === null ? "" : String(val);
  });
}

/**
 * Load a template, inject data, render to PNG, return as base64 string.
 */
export async function renderTemplate(
  templateName: string,
  data: Record<string, any>,
  options: { fullPage?: boolean; width?: number } = {}
): Promise<string> {
  // Resolve templates folder from project root
  const templateDir = path.resolve(process.cwd(), "src", "renderer", "templates");
  const templatePath = path.join(templateDir, `${templateName}.html`);

  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template not found: ${templatePath}`);
  }

  let html = fs.readFileSync(templatePath, "utf-8");

  // Load shared CSS
  const cssPath = path.join(templateDir, "common.css");
  let css = "";
  if (fs.existsSync(cssPath)) {
    css = fs.readFileSync(cssPath, "utf-8");
  }
  html = html.replace("/* %%COMMON_CSS%% */", css);

  const config = getConfig();
  const renderCfg = config.render || { image_quality: 90, max_height: 8000, theme: "dark" };
  const theme = renderCfg.theme || "dark";
  html = html.replace("<body>", `<body class="${theme}-theme">`);

    return await withRenderSlot(async () => {
      const renderedData = { ...data };
      if (data.avatarUrl !== undefined) renderedData.avatarUrl = escapeHtml(await cachedAvatar(String(data.avatarUrl)));
      const renderedHtml = fillTemplate(html, renderedData);
      await initRenderer();
      const page = await browser!.newPage();
      try {
        const viewportWidth = options.width || 800;
        await page.setViewport({ width: viewportWidth, height: 100, deviceScaleFactor: 2 });
        await page.emulateTimezone("Asia/Shanghai");
        await page.setJavaScriptEnabled(false);
        await page.setContent(renderedHtml, { waitUntil: "domcontentloaded", timeout: 15000 });
        await page.setJavaScriptEnabled(true);

        // Check if page contains .mermaid diagrams and render them via local Mermaid
        const hasMermaid = await page.evaluate(() => !!document.querySelector(".mermaid"));
        if (hasMermaid) {
          try {
            const possiblePaths = [
              path.resolve(__dirname, "../../node_modules/mermaid/dist/mermaid.min.js"),
              path.resolve(__dirname, "../node_modules/mermaid/dist/mermaid.min.js"),
              path.resolve(process.cwd(), "node_modules/mermaid/dist/mermaid.min.js"),
            ];
            const mermaidPath = possiblePaths.find((p) => fs.existsSync(p));
            if (mermaidPath) {
              await page.addScriptTag({ path: mermaidPath });
              await page.evaluate(async () => {
                const isDark =
                  document.body.classList.contains("dark-theme") ||
                  document.body.classList.contains("github-dark-dimmed-theme") ||
                  document.body.classList.contains("github-dark-high-contrast-theme") ||
                  !document.body.classList.contains("light-theme");
                const m = (window as any).mermaid;
                if (m) {
                  m.initialize({
                    startOnLoad: false,
                    theme: isDark ? "dark" : "default",
                    securityLevel: "strict",
                    fontFamily:
                      "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
                    themeVariables: isDark
                      ? {
                          darkMode: true,
                          background: "#161b22",
                          primaryColor: "#1f6feb",
                          primaryTextColor: "#e6edf3",
                          primaryBorderColor: "#388bfd",
                          lineColor: "#58a6ff",
                          secondaryColor: "#21262d",
                          tertiaryColor: "#161b22",
                        }
                      : undefined,
                  });
                  for (const node of Array.from(document.querySelectorAll<HTMLElement>(".mermaid"))) {
                    const source = node.textContent || "";
                    if (await m.parse(source, { suppressErrors: true })) {
                      await m.run({ nodes: [node] });
                    } else {
                      node.classList.remove("mermaid");
                      console.warn("[Renderer] Invalid Mermaid diagram, preserving source");
                    }
                  }
                }
              });
            }
          } catch (mErr: any) {
            console.error("[Renderer] Mermaid rendering error:", mErr.message);
          }
        }

        await page.evaluate(async (avatarPlaceholder) => {
          const waitForImage = async (img: HTMLImageElement) => {
            img.loading = "eager";
            img.onerror = null;
            try {
              await img.decode();
              if (!img.naturalWidth) throw new Error("Empty image");
            } catch {
              if (!img.classList.contains("avatar")) throw new Error("Content image failed to load");
              img.src = avatarPlaceholder;
              await img.decode();
            }
          };
          let timer: ReturnType<typeof setTimeout>;
          try {
            await Promise.race([
              Promise.all([document.fonts.ready, ...Array.from(document.images, waitForImage)]),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Image or font loading timed out; refusing incomplete screenshot")), 12000);
              }),
            ]);
          } finally {
            clearTimeout(timer!);
          }
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        }, fallbackAvatar);

        // Auto-calculate content height and enforce max height limits
        const bodyHeight = await page.evaluate(() => {
          return document.body.scrollHeight;
        });

        const requestedFullPage = renderCfg.max_height === 0 || !!options.fullPage;
        const configuredCap = renderCfg.max_screenshot_height ?? DEFAULT_SCREENSHOT_CAP;
        const maxScreenshotHeight = configuredCap <= 0 ? HARD_SCREENSHOT_CAP : Math.min(configuredCap, HARD_SCREENSHOT_CAP);
        const heightLimit = !requestedFullPage && renderCfg.max_height > 0
          ? Math.min(renderCfg.max_height, maxScreenshotHeight)
          : maxScreenshotHeight;
        const finalHeight = Math.max(1, Math.min(bodyHeight + 20, heightLimit));
        const fullPage = requestedFullPage && bodyHeight + 20 <= heightLimit;

        const screenshot = await page.screenshot({
          type: "jpeg",
          quality: renderCfg.image_quality,
          fullPage: fullPage,
          clip: fullPage ? undefined : { x: 0, y: 0, width: viewportWidth, height: finalHeight },
        });

        return Buffer.from(screenshot).toString("base64");
      } finally {
        await page.close();
      }
    });
}

/**
 * Defensively repair unclosed markdown code fences.
 * If an author forgets to close a code fence (``` or ~~~), subsequent sections
 * (like bot summaries "## Summary by...", <details>, or EOF) would otherwise
 * get swallowed into a monolithic <pre><code> block.
 */
export function repairUnclosedFences(md: string): string {
  if (!md) return "";
  const lines = md.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (match) {
      const char = match[2][0];
      const len = match[2].length;
      if (!inFence) {
        inFence = true;
        fenceChar = char;
        fenceLen = len;
      } else if (char === fenceChar && len >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    } else if (inFence) {
      // If inside an open fence we encounter major top-level markdown headers,
      // details/summary tags, horizontal rules, or known bot summary headers,
      // it is virtually certain that the author forgot to close their code fence.
      if (
        /^(##+\s|<details[\s>]|---\s*$|\*\*Summary by|\bSummary by Sourcery\b)/i.test(
          line.trim()
        )
      ) {
        const closeFence = fenceChar.repeat(fenceLen);
        lines.splice(i, 0, closeFence);
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        i++; // skip the inserted close fence
      }
    }
  }

  if (inFence && fenceChar) {
    lines.push(fenceChar.repeat(fenceLen));
  }

  return lines.join("\n");
}

/**
 * Convert markdown text to safe HTML for use inside templates.
 */
export function markdownToHtml(md: string, maxLength: number = 50000): string {
  if (!md) return "";
  const repaired = repairUnclosedFences(md);
  // Truncate very long markdown to avoid crashing the parser, but allow large limits
  const truncated = repaired.length > maxLength ? repaired.slice(0, maxLength) + "\n\n..." : repaired;
  const raw = marked.parse(truncated, { async: false }) as string;
  // Sanitize the rendered HTML: allow GitHub-flavored markdown markup but
  // strip scripts, event handlers, iframes, javascript: URLs, etc.
  return sanitizeHtml(raw, {
    allowedTags: [
      "p", "br", "hr", "strong", "b", "em", "i", "u", "s", "del", "ins",
      "code", "pre", "blockquote", "a", "ul", "ol", "li", "h1", "h2", "h3",
      "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td",
      "span", "div", "img", "input", "sup", "sub", "details", "summary", "kbd",
    ],
    allowedAttributes: {
      a: ["href", "title", "target", "rel"],
      img: ["src", "alt", "title"],
      input: ["type", "checked", "disabled"],
      code: ["class"],
      pre: ["class"],
      div: ["class"],
      span: ["class"],
      details: ["open"],
      th: ["align"],
      td: ["align"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    transformTags: {
      a: sanitizeHtml.simpleTransform("a", {
        rel: "noopener noreferrer nofollow",
        target: "_blank",
      }),
    },
  });
}

/**
 * Application utilities
 */

// Track when the service started for uptime calculations
export const serviceStartTime = Date.now();

const shanghaiTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/**
 * Format display timestamps in Shanghai time, independent of the system timezone.
 */
export function formatShanghaiTime(date: string | number | Date = new Date()): string {
  const parts = Object.fromEntries(
    shanghaiTimeFormatter
      .formatToParts(date instanceof Date ? date : new Date(date))
      .map(({ type, value }) => [type, value])
  );
  return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/**
 * Escape HTML special characters
 */
export function escapeHtml(str: string): string {
  if (!str) return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Neutralize OneBot/CQ codes in arbitrary text so that GitHub-controlled
 * content (commit messages, titles, usernames...) cannot inject
 * [CQ:image/at/record/...] codes into outgoing QQ messages.
 */
export function sanitizeTextForCq(text: string): string {
  if (!text) return "";
  // Replace the opening bracket of [CQ:...] with a full-width bracket,
  // which QQ displays literally and does not parse as a code.
  return text.replace(/\[CQ:/gi, "［CQ:");
}

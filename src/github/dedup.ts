/**
 * Event Deduplication Cache
 * Prevents identical GitHub events (received via Webhook and/or Poller)
 * from being processed multiple times.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

const DELIVERY_CONTEXT = new AsyncLocalStorage<string | null>();
const DELIVERED_TARGETS = new Map<string, number>();
const IN_FLIGHT_DELIVERIES = new Map<string, Promise<void>>();
const MAX_DELIVERY_CACHE_SIZE = 10000;

const PROCESSED_EVENTS = new Map<string, number>();
const MAX_CACHE_SIZE = 2000;
const TTL_MS = 30 * 60 * 1000; // 30 minutes TTL

/** Keep commands and other non-event sends outside this delivery context. */
export function withEventDeliveryContext<T>(
  fingerprint: string | null,
  fn: () => Promise<T>
): Promise<T> {
  return DELIVERY_CONTEXT.run(fingerprint, fn);
}

/**
 * Record acknowledged deliveries only. Images and text share a target key so
 * a retry with a different rendering/fallback does not resend successful targets.
 * This is an in-memory, bounded TTL cache, not an exactly-once guarantee.
 */
export function withEventTargetDelivery(
  botId: string,
  target: { type: string; id: string },
  send: () => Promise<void>
): Promise<void> {
  const fingerprint = DELIVERY_CONTEXT.getStore();
  if (!fingerprint) return Promise.resolve().then(send);

  cleanExpiredEntries(DELIVERED_TARGETS);
  const key = JSON.stringify([fingerprint, botId, target.type, String(target.id)]);
  const pending = IN_FLIGHT_DELIVERIES.get(key);
  if (pending) return pending;
  if (DELIVERED_TARGETS.has(key)) return Promise.resolve();

  const delivery = Promise.resolve()
    .then(send)
    .then(() => {
      cleanExpiredEntries(DELIVERED_TARGETS);
      DELIVERED_TARGETS.set(key, Date.now());
      if (DELIVERED_TARGETS.size > MAX_DELIVERY_CACHE_SIZE) {
        const oldest = DELIVERED_TARGETS.keys().next().value;
        if (oldest !== undefined) DELIVERED_TARGETS.delete(oldest);
      }
    })
    .finally(() => {
      IN_FLIGHT_DELIVERIES.delete(key);
    });
  IN_FLIGHT_DELIVERIES.set(key, delivery);
  return delivery;
}

function stableJson(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function objectFingerprint(repo: string, event: string, action: string, object: any): string | null {
  if (!object?.id) return null;
  const base = `${repo}:${event}:${action}:${object.id}`;
  if (action !== "edited") return base;
  if (object.updated_at) return `${base}:${object.updated_at}`;

  // Hash content, not delivery IDs, sender metadata or object key ordering.
  const content = {
    title: object.title,
    body: object.body,
    name: object.name,
    tag_name: object.tag_name,
    target_commitish: object.target_commitish,
    draft: object.draft,
    prerelease: object.prerelease,
    base: object.base?.ref,
  };
  return `${base}:content:${createHash("sha256").update(stableJson(content)).digest("hex")}`;
}

/**
 * Generate a unique fingerprint for a GitHub event payload.
 */
export function getEventFingerprint(eventType: string, payload: any): string | null {
  const repo = payload.repository?.full_name || payload.repo || "";
  if (!repo) return null;

  const action = payload.action || "";

  switch (eventType) {
    case "issues":
      return objectFingerprint(repo, eventType, action, payload.issue);

    case "pull_request":
      return objectFingerprint(repo, eventType, action, payload.pull_request);

    case "issue_comment":
      return objectFingerprint(repo, eventType, action, payload.comment);

    case "commit_comment":
      return objectFingerprint(repo, eventType, action, payload.comment);

    case "pull_request_review":
      return objectFingerprint(repo, eventType, action, payload.review);

    case "pull_request_review_comment":
      return objectFingerprint(repo, eventType, action, payload.comment);

    case "push": {
      const commitSha =
        payload.head ||
        payload.after ||
        (payload.commits && payload.commits.length > 0
          ? payload.commits[payload.commits.length - 1].id
          : "");
      const ref = payload.ref || "";
      return commitSha ? `${repo}:push:${ref}:${commitSha}` : null;
    }

    case "release":
      return objectFingerprint(repo, eventType, action, payload.release);

    case "star":
    case "watch":
      // Ignore the action here: the webhook sends "started" while the
      // poller normalizes WatchEvent to "created". Same person starring the
      // same repo should always deduplicate to the same fingerprint.
      return payload.sender?.login ? `${repo}:star:${payload.sender.login}` : null;

    case "fork":
      return payload.forkee?.id
        ? `${repo}:fork:${payload.forkee.id}`
        : null;

    default:
      return null;
  }
}

/**
 * Check if an event fingerprint has already been processed recently.
 */
export function isEventProcessed(fingerprint: string): boolean {
  cleanExpired();
  return PROCESSED_EVENTS.has(fingerprint);
}

/**
 * Mark an event fingerprint as processed.
 */
export function markEventProcessed(fingerprint: string): void {
  cleanExpired();
  PROCESSED_EVENTS.set(fingerprint, Date.now());

  // Prevent memory growth beyond max limit
  if (PROCESSED_EVENTS.size > MAX_CACHE_SIZE) {
    const oldestKey = PROCESSED_EVENTS.keys().next().value;
    if (oldestKey) {
      PROCESSED_EVENTS.delete(oldestKey);
    }
  }
}

/**
 * Remove a fingerprint from the processed cache.
 * Used to roll back the dedup mark when routing fails, so a transient
 * handler error does not swallow the event until the TTL expires.
 */
export function deleteProcessedEvent(fingerprint: string): void {
  PROCESSED_EVENTS.delete(fingerprint);
}

/**
 * Remove expired entries from the cache.
 */
function cleanExpired(): void {
  cleanExpiredEntries(PROCESSED_EVENTS);
}

function cleanExpiredEntries(cache: Map<string, number>): void {
  const now = Date.now();
  for (const [key, timestamp] of cache) {
    if (now - timestamp > TTL_MS) cache.delete(key);
  }
}

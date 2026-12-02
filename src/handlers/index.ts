import { IBotClient } from "../bot/types";
import { BotManager } from "../bot/manager";
import { handleIssues } from "./issues";
import { handlePullRequest } from "./pull_request";
import { handlePush } from "./push";
import { handleRelease } from "./release";
import { handleStar } from "./star";
import { handleFork } from "./fork";
import { handleComment } from "./comment";
import {
  getEventFingerprint,
  isEventProcessed,
  markEventProcessed,
  withEventDeliveryContext,
  withEventTargetDelivery,
} from "../github/dedup";

const IN_FLIGHT_EVENTS = new Map<string, Promise<void>>();

function deliveryAwareBot(bot: IBotClient): IBotClient {
  return new Proxy(bot, {
    get(client, property) {
      const method = Reflect.get(client, property, client);
      if (property === "sendImageToTarget" || property === "sendTextToTarget") {
        return (target: { type: string; id: string; botId?: string }, ...args: any[]) => {
          const send = () => method.call(client, target, ...args);
          // Managers record each actual bot delivery themselves. An aggregate
          // manager mark would conflate different bots targeting the same group.
          return client instanceof BotManager ? send() : withEventTargetDelivery(client.id, target, send);
        };
      }
      return typeof method === "function" ? method.bind(client) : method;
    },
  });
}

/**
 * Route GitHub webhook events to their handlers.
 */
export function routeEvent(
  event: string,
  payload: any,
  bot: IBotClient
): Promise<void> {
  const fingerprint = getEventFingerprint(event, payload);
  if (fingerprint) {
    const pending = IN_FLIGHT_EVENTS.get(fingerprint);
    if (pending) return pending;
    if (isEventProcessed(fingerprint)) {
      console.log(`[Router] Duplicate event ignored (fingerprint: ${fingerprint})`);
      return Promise.resolve();
    }
  }

  // Register before entering a handler, so concurrent webhook/poller requests
  // observe the same completion (including rejection), never a premature mark.
  const delivery = Promise.resolve()
    .then(() => withEventDeliveryContext(fingerprint, () => dispatchEvent(event, payload, deliveryAwareBot(bot))))
    .then(() => {
      if (fingerprint) markEventProcessed(fingerprint);
    })
    .finally(() => {
      if (fingerprint) IN_FLIGHT_EVENTS.delete(fingerprint);
    });
  if (fingerprint) IN_FLIGHT_EVENTS.set(fingerprint, delivery);
  return delivery;
}

async function dispatchEvent(event: string, payload: any, bot: IBotClient): Promise<void> {
  const repoName = payload.repository?.full_name || "unknown";
    console.log(
      `[Router] Routing event: ${event}${payload.action ? `/${payload.action}` : ""} from ${repoName}`
    );

    switch (event) {
      case "issues":
        await handleIssues(payload, bot);
        break;

      case "pull_request":
        await handlePullRequest(payload, bot);
        break;

      case "push":
        await handlePush(payload, bot);
        break;

      case "release":
        await handleRelease(payload, bot);
        break;

      case "star":
      case "watch":
        await handleStar(payload, bot);
        break;

      case "fork":
        await handleFork(payload, bot);
        break;

      case "issue_comment":
      case "commit_comment":
      case "pull_request_review":
      case "pull_request_review_comment":
        await handleComment(event, payload, bot);
        break;

      case "ping":
        console.log(
          `[Router] Ping received from ${repoName}: ${payload.zen || ""}`
        );
        break;

      default:
        console.log(
          `[Router] Unhandled event: ${event}${payload.action ? `/${payload.action}` : ""}`
        );
        break;
    }
}

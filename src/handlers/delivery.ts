import { IBotClient } from "../bot/types";

export type DeliveryTarget = { type: string; id: string; botId?: string };

/**
 * Deliver an event to every subscriber, one target at a time.
 *
 * A failing target must not starve the remaining targets, so failures are
 * collected and only reported after every target had its turn. Delivery
 * retries are already bounded inside BotManager (and successful targets are
 * deduplicated), so re-throwing here only asks the poller for a few bounded
 * rounds instead of an endless one.
 */
export async function deliverToTargets<T extends DeliveryTarget>(
  bot: IBotClient,
  targets: T[],
  send: (bot: IBotClient, target: T) => Promise<void>,
  label: string
): Promise<void> {
  const errors: unknown[] = [];
  for (const target of targets) {
    try {
      await send(bot, target);
    } catch (e: any) {
      errors.push(e);
      console.error(
        `[Handler:${label}] Delivery failed for ${target.type}:${target.id}${target.botId ? ` (bot ${target.botId})` : ""}:`,
        e?.message || e
      );
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `[Handler:${label}] Failed to deliver to ${errors.length}/${targets.length} target(s)`
    );
  }
}

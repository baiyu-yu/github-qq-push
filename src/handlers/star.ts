import { renderTemplate } from "../renderer";
import { getAvatarUrl } from "../github/api";
import { findSubscribers } from "../config";
import { IBotClient } from "../bot/types";
import { deliverToTargets } from "./delivery";
import { escapeHtml, formatShanghaiTime } from "../utils";

export async function handleStar(
  payload: any,
  bot: IBotClient
): Promise<void> {
  const action = payload.action;
  // Webhook "watch" events send action "started"; the Events API (polling)
  // is normalized to "created". Accept both so stars are not silently dropped.
  if (action !== "created" && action !== "started") return;

  const repo = payload.repository;
  const sender = payload.sender;

  const subscribers = findSubscribers(repo.full_name, "star");
  if (subscribers.length === 0) return;

  const timestamp = formatShanghaiTime(payload.created_at || undefined);

  const fallbackText =
    `[Star] ${sender.login} starred ${repo.full_name}\n` +
    `Star: ${repo.stargazers_count}`;

  let image: string;
  try {
    image = await renderTemplate("star", {
      repoFullName: repo.full_name,
      repoDescription: escapeHtml(repo.description || "没有描述"),
      avatarUrl: getAvatarUrl(sender?.login, sender?.avatar_url),
      senderName: sender.login,
      actionText: "starred 了仓库",
      timestamp,
      starCount: repo.stargazers_count,
      language: escapeHtml(repo.language || "未知"),
      forksCount: repo.forks_count || 0,
    });

  } catch (e) {
    console.error("[Handler:Star] Render failed, sending text:", e);
    await deliverToTargets(bot, subscribers, (b, target) => b.sendTextToTarget(target, fallbackText), "Star");
    return;
  }

  await deliverToTargets(bot, subscribers, (b, target) => b.sendImageToTarget(target, image, fallbackText), "Star");
}

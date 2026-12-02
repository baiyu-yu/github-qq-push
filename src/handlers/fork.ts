import { renderTemplate } from "../renderer";
import { getAvatarUrl } from "../github/api";
import { findSubscribers } from "../config";
import { IBotClient } from "../bot/types";
import { deliverToTargets } from "./delivery";
import { escapeHtml, formatShanghaiTime } from "../utils";

export async function handleFork(
  payload: any,
  bot: IBotClient
): Promise<void> {
  const repo = payload.repository;
  const forkee = payload.forkee;
  const sender = payload.sender;

  const subscribers = findSubscribers(repo.full_name, "fork");
  if (subscribers.length === 0) return;

  const timestamp = formatShanghaiTime(payload.created_at || undefined);

  const fallbackText =
    `[Fork] ${sender.login} forked ${repo.full_name}\n` +
    `→ ${forkee.full_name}\n` +
    `Fork: ${repo.forks_count}`;

  let image: string;
  try {
    image = await renderTemplate("fork", {
      repoFullName: repo.full_name,
      forkFullName: escapeHtml(forkee.full_name),
      avatarUrl: getAvatarUrl(sender?.login, sender?.avatar_url),
      senderName: sender.login,
      timestamp,
      forksCount: repo.forks_count || 0,
      starsCount: repo.stargazers_count || 0,
    });

  } catch (e) {
    console.error("[Handler:Fork] Render failed, sending text:", e);
    await deliverToTargets(bot, subscribers, (b, target) => b.sendTextToTarget(target, fallbackText), "Fork");
    return;
  }

  await deliverToTargets(bot, subscribers, (b, target) => b.sendImageToTarget(target, image, fallbackText), "Fork");
}

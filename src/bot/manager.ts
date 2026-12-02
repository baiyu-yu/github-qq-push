import { BotInstanceConfig, BotProtocol } from "../config";
import { IBotClient, BotInfo, BotConnectionState, SendMessageOptions } from "./types";
import { createBotInstance } from "./factory";
import { withEventTargetDelivery } from "../github/dedup";
import { RetryOptions, withRetry } from "../retry";

/**
 * Bounded per-bot delivery retry. A single bot/group failure is retried a few
 * times in-process (no disk queue), then reported and skipped so other bots
 * and later pushes keep flowing.
 */
export const DELIVERY_RETRY: Required<Omit<RetryOptions, "label">> = {
  attempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 4000,
};

export class BotManager implements IBotClient {
  public readonly id = "bot-manager";
  public readonly name = "Bot Manager";
  public readonly protocol = "onebot" as const;

  private bots = new Map<string, IBotClient>();
  private botConfigs = new Map<string, BotInstanceConfig>();
  private messageHandler: ((msg: any, bot: IBotClient) => Promise<void>) | null = null;

  public onMessageCallback: ((msg: any) => Promise<void>) | null = null;

  constructor(bots?: BotInstanceConfig[]) {
    if (bots) {
      for (const cfg of bots) {
        this.addBot(cfg, false);
      }
    }
  }

  public setMessageHandler(handler: (msg: any, bot: IBotClient) => Promise<void>) {
    this.messageHandler = handler;
    for (const [_, bot] of this.bots) {
      bot.onMessageCallback = async (msg) => {
        if (this.messageHandler) {
          await this.messageHandler(msg, bot);
        }
      };
    }
  }

  public getBot(id: string): IBotClient | undefined {
    return this.bots.get(id);
  }

  public getAllBots(): IBotClient[] {
    return Array.from(this.bots.values());
  }

  public getAllConfigs(): BotInstanceConfig[] {
    return Array.from(this.botConfigs.values());
  }

  public addBot(cfg: BotInstanceConfig, autoConnect = true): IBotClient {
    if (this.bots.has(cfg.id)) {
      this.removeBot(cfg.id);
    }

    this.botConfigs.set(cfg.id, { ...cfg });
    const bot = createBotInstance(cfg);
    bot.onMessageCallback = async (msg) => {
      if (this.messageHandler) {
        await this.messageHandler(msg, bot);
      } else if (this.onMessageCallback) {
        await this.onMessageCallback(msg);
      }
    };

    this.bots.set(cfg.id, bot);

    if (autoConnect && cfg.enabled !== false) {
      console.log(`[BotManager] Connecting bot instance "${cfg.name}" (${cfg.id}, ${cfg.protocol})...`);
      bot.connect();
    }

    return bot;
  }

  public updateBot(cfg: BotInstanceConfig): void {
    const existing = this.bots.get(cfg.id);
    this.botConfigs.set(cfg.id, { ...cfg });

    if (!existing) {
      this.addBot(cfg, true);
      return;
    }

    // If protocol changed, recreate
    const oldProtocol = existing.protocol;
    if (oldProtocol !== cfg.protocol) {
      console.log(
        `[BotManager] Bot "${cfg.id}" protocol changed (${oldProtocol} -> ${cfg.protocol}). Recreating...`
      );
      this.removeBot(cfg.id);
      this.addBot(cfg, true);
      return;
    }

    if (cfg.name) {
      (existing as any).name = cfg.name;
    }

    if (cfg.enabled === false) {
      console.log(`[BotManager] Bot "${cfg.id}" is disabled. Disconnecting...`);
      existing.disconnect();
      return;
    }

    // Update inner config
    if (cfg.protocol === "onebot" && cfg.onebot) {
      existing.updateConfig(cfg.onebot);
    } else if (cfg.protocol === "milky" && cfg.milky) {
      existing.updateConfig(cfg.milky);
    } else if (cfg.protocol === "qqbot" && cfg.qqbot) {
      existing.updateConfig(cfg.qqbot);
    }

    const state = existing.getConnectionState();
    if (!state.connected && !state.stopped) {
      existing.connect();
    }
  }

  public removeBot(id: string): boolean {
    const bot = this.bots.get(id);
    if (!bot) return false;

    console.log(`[BotManager] Removing bot instance "${id}"...`);
    try {
      bot.disconnect();
    } catch (e: any) {
      console.error(`[BotManager] Error disconnecting bot "${id}":`, e.message);
    }

    this.bots.delete(id);
    this.botConfigs.delete(id);
    return true;
  }

  public reconnectBot(id: string): boolean {
    const bot = this.bots.get(id);
    if (!bot) return false;
    const cfg = this.botConfigs.get(id);
    if (cfg && cfg.enabled === false) {
      cfg.enabled = true;
    }
    bot.forceReconnect();
    return true;
  }

  public stopBot(id: string): boolean {
    const bot = this.bots.get(id);
    if (!bot) return false;
    bot.stopReconnect();
    return true;
  }

  public connect(): void {
    for (const [id, bot] of this.bots) {
      const cfg = this.botConfigs.get(id);
      if (cfg?.enabled !== false) {
        console.log(`[BotManager] Connecting bot "${bot.name}" (${id})...`);
        bot.connect();
      }
    }
  }

  public disconnect(): void {
    for (const [id, bot] of this.bots) {
      console.log(`[BotManager] Disconnecting bot "${bot.name}" (${id})...`);
      bot.disconnect();
    }
  }

  public forceReconnect(): void {
    for (const [_, bot] of this.bots) {
      bot.forceReconnect();
    }
  }

  public stopReconnect(): void {
    for (const [_, bot] of this.bots) {
      bot.stopReconnect();
    }
  }

  public getConnectionState(): BotConnectionState {
    const states = Array.from(this.bots.values()).map((b) => b.getConnectionState());
    const anyConnected = states.some((s) => s.connected);
    const allStopped = states.length > 0 && states.every((s) => s.stopped);
    return {
      connected: anyConnected,
      stopped: allStopped,
      attempts: states.reduce((max, s) => Math.max(max, s.attempts), 0),
      maxAttempts: 5,
    };
  }

  public getBotInfo(): BotInfo | null {
    for (const bot of this.bots.values()) {
      const info = bot.getBotInfo();
      if (info) return info;
    }
    return null;
  }

  public updateConfig(newConfig: any): void {
    // No-op on manager level
  }

  public getBotStates(): Array<{
    id: string;
    name: string;
    protocol: BotProtocol;
    enabled: boolean;
    connected: boolean;
    stopped: boolean;
    attempts: number;
    maxAttempts: number;
    state: BotConnectionState;
    info: BotInfo | null;
    botInfo: BotInfo | null;
  }> {
    return Array.from(this.bots.entries()).map(([id, bot]) => {
      const cfg = this.botConfigs.get(id);
      const state = bot.getConnectionState();
      const info = bot.getBotInfo();
      return {
        id,
        name: bot.name,
        protocol: bot.protocol,
        enabled: cfg?.enabled !== false,
        connected: state.connected,
        stopped: state.stopped,
        attempts: state.attempts,
        maxAttempts: state.maxAttempts,
        state,
        info,
        botInfo: info,
      };
    });
  }

  // --- Dispatching to Targets ---

  private eligibleBots(botId?: string): IBotClient[] {
    if (botId) {
      const bot = this.bots.get(botId);
      const cfg = this.botConfigs.get(botId);
      if (!bot || !cfg) throw new Error(`[BotManager] Bot "${botId}" not found`);
      if (cfg.enabled === false) throw new Error(`[BotManager] Bot "${botId}" is disabled`);
      if (bot.getConnectionState().stopped) throw new Error(`[BotManager] Bot "${botId}" is stopped`);
      return [bot];
    }

    // A QQBot webhook can send proactive REST messages without a live WS.
    // Let clients report transport failures rather than filtering by connected.
    const bots = Array.from(this.bots.entries())
      .filter(([id, bot]) => this.botConfigs.has(id) &&
        this.botConfigs.get(id)?.enabled !== false && !bot.getConnectionState().stopped)
      .map(([, bot]) => bot);
    if (bots.length === 0) throw new Error("[BotManager] No eligible bots to send messages");
    return bots;
  }

  private async dispatchToTarget(
    target: { type: string; id: string; botId?: string },
    send: (bot: IBotClient) => Promise<void>
  ): Promise<void> {
    const bots = this.eligibleBots(target.botId);
    // Each bot is retried independently: one dead target never spends another
    // bot's retry budget or blocks delivery to it.
    const results = await Promise.allSettled(bots.map((bot) =>
      withEventTargetDelivery(bot.id, target, () =>
        withRetry(() => send(bot), {
          ...DELIVERY_RETRY,
          label: `${target.type}:${target.id} via bot ${bot.id}`,
        })
      )));
    const errors: unknown[] = [];
    results.forEach((result, index) => {
      if (result.status === "rejected") {
        console.warn(`[BotManager] Send to ${target.type}:${target.id} failed on bot ${bots[index].id}:`, result.reason);
        errors.push(result.reason);
      }
    });
    // Partial success must still reject, so the event can retry failed bots.
    if (errors.length > 0) {
      throw new AggregateError(errors, `[BotManager] Failed to send to ${target.type}:${target.id} on ${errors.length} bot(s)`);
    }
  }

  public async sendImageToTarget(
    target: { type: string; id: string; botId?: string },
    imageBase64: string,
    fallbackText?: string,
    options?: SendMessageOptions
  ): Promise<void> {
    await this.dispatchToTarget(target, (bot) =>
      bot.sendImageToTarget(target, imageBase64, fallbackText, options));
  }

  public async sendTextToTarget(
    target: { type: string; id: string; botId?: string },
    text: string,
    options?: SendMessageOptions
  ): Promise<void> {
    await this.dispatchToTarget(target, (bot) => bot.sendTextToTarget(target, text, options));
  }

  public async sendGroupImage(
    groupId: string,
    imageBase64: string,
    fallbackText?: string,
    options?: SendMessageOptions
  ): Promise<void> {
    await this.sendImageToTarget({ type: "group", id: groupId }, imageBase64, fallbackText, options);
  }

  public async sendGroupText(
    groupId: string,
    text: string,
    options?: SendMessageOptions
  ): Promise<void> {
    await this.sendTextToTarget({ type: "group", id: groupId }, text, options);
  }

  public async sendPrivateImage(
    userId: string,
    imageBase64: string,
    fallbackText?: string,
    options?: SendMessageOptions
  ): Promise<void> {
    await this.sendImageToTarget({ type: "private", id: userId }, imageBase64, fallbackText, options);
  }

  public async sendPrivateText(
    userId: string,
    text: string,
    options?: SendMessageOptions
  ): Promise<void> {
    await this.sendTextToTarget({ type: "private", id: userId }, text, options);
  }

  public getMessageMetadata(messageId: string): string | undefined {
    for (const bot of this.bots.values()) {
      const meta = bot.getMessageMetadata(messageId);
      if (meta) return meta;
    }
    return undefined;
  }

  public storeMessageMetadata(messageId: string, metadata: string): void {
    for (const bot of this.bots.values()) {
      bot.storeMessageMetadata(messageId, metadata);
    }
  }

  public async callApi(action: string, params?: Record<string, any>): Promise<any> {
    for (const bot of this.bots.values()) {
      try {
        return await bot.callApi(action, params);
      } catch (e) {
        // Try next bot
      }
    }
    throw new Error("No bot available to handle callApi: " + action);
  }
}

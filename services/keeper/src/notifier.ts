export interface Notifier {
  notify(level: "info" | "warn" | "error", message: string): Promise<void>;
}

export class ConsoleNotifier implements Notifier {
  async notify(level: "info" | "warn" | "error", message: string) {
    const line = `[keeper:${level}] ${message}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }
}

/** 開発と運営の Telegram に送る（仕様書 11.3）。失敗してもジョブは止めない */
export class TelegramNotifier implements Notifier {
  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly fallback: Notifier = new ConsoleNotifier(),
  ) {}

  async notify(level: "info" | "warn" | "error", message: string) {
    await this.fallback.notify(level, message);
    if (level === "info") return;
    try {
      await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: this.chatId, text: `[SmartPool keeper ${level}] ${message}` }),
      });
    } catch (e) {
      await this.fallback.notify("warn", `telegram notify failed: ${String(e)}`);
    }
  }
}

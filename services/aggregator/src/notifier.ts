export interface Notifier {
  notify(level: "info" | "warn" | "error", message: string): Promise<void>;
}

/** 標準出力へ（運用監視はログ収集側で拾う。Telegram 等への通知は keeper と同じ仕組みを後で共有する） */
export class ConsoleNotifier implements Notifier {
  async notify(level: "info" | "warn" | "error", message: string) {
    const line = `[aggregator:${level}] ${message}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }
}

/**
 * Minimal Telegram Bot API client (raw fetch, spec §4). The token is part of every request URL, so
 * every error text that leaves this file goes through `redact`.
 */
export type Update = { update_id: number; message?: { chat: { id: number }; text?: string } };

export class Telegram {
  constructor(private readonly token: string) {}

  redact(s: string): string {
    return this.token ? s.split(this.token).join('<token>') : s;
  }

  private async call<T>(method: string, body: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const c = (e as Error & { cause?: { code?: string } }).cause;
      throw new Error(this.redact(`${method}: ${(e as Error).message}${c?.code ? ` (${c.code})` : ''}`));
    }
    const json = (await res.json().catch(() => null)) as { ok: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } | null;
    if (!json?.ok) {
      const err = new Error(this.redact(`${method}: HTTP ${res.status} ${json?.description ?? ''}`.trim())) as Error & { retryAfter?: number };
      err.retryAfter = json?.parameters?.retry_after;
      throw err;
    }
    return json.result as T;
  }

  getUpdates(offset: number, timeoutSec = 30): Promise<Update[]> {
    return this.call<Update[]>('getUpdates', { offset, timeout: timeoutSec, allowed_updates: ['message'] }, (timeoutSec + 10) * 1000);
  }

  send(chatId: string, text: string): Promise<unknown> {
    return this.call('sendMessage', { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true });
  }

  setCommands(cmds: { command: string; description: string }[]): Promise<unknown> {
    return this.call('setMyCommands', { commands: cmds });
  }
}

/**
 * Telegram alerts + limited commands (spec §7.11).
 *
 * Alerts: engine `lh:alerts` (paper buys, sells, emergency exits, TRAPPED, closes, guard PAUSE /
 * RESUME), engine down/up from the `lh:health` heartbeat, and a daily summary at SUMMARY_HOUR in
 * SUMMARY_TZ (default midnight Manila).
 * Commands, only from TELEGRAM_ALLOWED_CHAT_IDS: /status /positions /pnl /sell /kill /resume /help.
 * /sell only exits a real paper position (through the engine command channel); nothing here opens
 * a position, changes caps or switches to LIVE (spec §7.11).
 * Nothing here can change caps, config or the mode (no command for it exists).
 *
 * Without TELEGRAM_BOT_TOKEN the service idles. With a token but no allowlist it answers nobody
 * and logs the chat id of whoever writes to it, so the owner can find their own id.
 * The token never appears in logs: every client error is redacted.
 */
import { setDefaultResultOrder } from 'node:dns';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { ago, commandOf, matchPosition, parseChatIds, parseSell, pnlText, positionsText, statusText, zoned, type Health, type Pnl, type PositionRow } from './format';
import { Telegram } from './telegram';
import { sendCommand } from '@lh/shared';

// The NAS has no IPv6 route and its IPv4 connect to Telegram can take > 250 ms (Node's default
// happy-eyeballs attempt timeout), which made fetch fail at random: prefer IPv4, wait longer.
setDefaultResultOrder('ipv4first');
setDefaultAutoSelectFamilyAttemptTimeout(2_500);

const ALERTS_CHANNEL = 'lh:alerts';
const HEALTH_KEY = 'lh:health';
const KILL_KEY = 'lh:kill';
const SUMMARY_KEY = 'lh:tg:summary-day';

const env = z
  .object({
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_ALLOWED_CHAT_IDS: z.string().default(''),
    REDIS_URL: z.string().default('redis://127.0.0.1:6382'),
    LH_API_URL: z.string().url().default('http://127.0.0.1:8796'),
    SUMMARY_TZ: z.string().default('Asia/Manila'),
    SUMMARY_HOUR: z.coerce.number().int().min(0).max(23).default(0),
    /** Guard PAUSE alerts wait this long; a RESUME inside the window cancels both (node-lag flaps). */
    PAUSE_ALERT_DELAY_SEC: z.coerce.number().int().min(0).default(30),
  })
  .safeParse(process.env);
if (!env.success) {
  console.error(`[tg] bad config: ${env.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  process.exit(1);
}
const cfg = env.data;
const tg = new Telegram(cfg.TELEGRAM_BOT_TOKEN);
const log = (m: string) => console.log(`${new Date().toISOString()} ${tg.redact(m)}`);
const chats = parseChatIds(cfg.TELEGRAM_ALLOWED_CHAT_IDS);

if (!cfg.TELEGRAM_BOT_TOKEN) {
  log('[tg] TELEGRAM_BOT_TOKEN not set: idle (add it to .env and restart this service)');
  setInterval(() => {}, 3_600_000);
} else {
  void start();
}

async function start(): Promise<void> {
  if (!chats.size) log('[tg] TELEGRAM_ALLOWED_CHAT_IDS empty: answering nobody; message the bot and the chat id is logged here');
  const redis = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: 1, retryStrategy: (n) => Math.min(30_000, 500 * 2 ** Math.min(n, 6)) });
  const sub = new Redis(cfg.REDIS_URL, { retryStrategy: (n) => Math.min(30_000, 500 * 2 ** Math.min(n, 6)) });
  redis.on('error', () => {});
  sub.on('error', (e) => log(`[tg] redis: ${e.message}`));

  // ---- outbox: one message per ~1.1 s (Telegram's per-chat limit), honours 429 retry_after ----
  const queue: string[] = [];
  let sending = false;
  const notify = (text: string) => {
    if (!chats.size) return;
    if (queue.length >= 60) queue.splice(0, queue.length - 59, `… ${queue.length - 59} alerts dropped (too many at once)`);
    queue.push(text);
    void drain();
  };
  async function drain(): Promise<void> {
    if (sending) return;
    sending = true;
    try {
      while (queue.length) {
        const text = queue[0]!;
        let wait = 1_100;
        try {
          for (const c of chats) await tg.send(c, text);
          queue.shift();
        } catch (e) {
          const err = e as Error & { retryAfter?: number };
          log(`[tg] send failed: ${err.message}`);
          if (err.retryAfter) wait = err.retryAfter * 1000;
          else {
            queue.shift(); // a bad message must not block the queue
            wait = 5_000;
          }
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    } finally {
      sending = false;
    }
  }

  // ---- engine alerts ----
  const pendingPauses: NodeJS.Timeout[] = [];
  let pausesSent = 0;
  await sub.subscribe(ALERTS_CHANNEL);
  sub.on('message', (_ch, raw) => {
    let a: { kind?: string; text?: string };
    try {
      a = JSON.parse(raw) as typeof a;
    } catch {
      return;
    }
    const text = String(a.text ?? '').slice(0, 1000);
    if (a.kind === 'pause') {
      const t = setTimeout(() => {
        pendingPauses.splice(pendingPauses.indexOf(t), 1);
        pausesSent++;
        notify(`⏸ ${text}`);
      }, cfg.PAUSE_ALERT_DELAY_SEC * 1000);
      pendingPauses.push(t);
    } else if (a.kind === 'resume') {
      const t = pendingPauses.shift();
      if (t) clearTimeout(t); // paused and resumed inside the window: say nothing
      else if (pausesSent > 0) {
        pausesSent--;
        notify(`▶ ${text}`);
      }
    } else {
      const icon: Record<string, string> = { buy: '🟢', sell: '💰', close: '✅', emergency: '🚨', trapped: '🪤', engine: 'ℹ️', manual: '✋' };
      notify(`${icon[a.kind ?? ''] ?? '•'} ${text}`);
    }
  });

  // ---- helpers for commands / summary ----
  const health = async (): Promise<Health | null> => {
    const v = await redis.get(HEALTH_KEY);
    return v ? (JSON.parse(v) as Health) : null;
  };
  const api = async <T>(path: string): Promise<T> => {
    const res = await fetch(new URL(path, cfg.LH_API_URL), { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`API ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  const pnlReport = async (hours: number, title: string) => {
    const [h, real, shadow] = await Promise.all([health().catch(() => null), api<Pnl>(`/pnl?hours=${hours}&lane=real`), api<Pnl>(`/pnl?hours=${hours}&lane=shadow`)]);
    return `${pnlText(title, real, h?.bnbUsd)}\n\n${pnlText('Shadow lanes (what-ifs)', shadow, h?.bnbUsd)}`;
  };

  // ---- engine up/down from the heartbeat (the key expires 15 s after the last beat) ----
  let engineUp: boolean | null = null;
  let downSince = 0;
  let misses = 0;
  setInterval(() => {
    void health().then(
      (h) => {
        if (h) {
          misses = 0;
          if (engineUp === false) notify(`ℹ️ Engine back up (was down ${ago(Date.now() - downSince)})`);
          engineUp = true;
        } else if (++misses === 2) {
          if (engineUp !== false) {
            downSince = Date.now();
            notify('🚨 Engine DOWN: no heartbeat for 30 s');
          }
          engineUp = false;
        }
      },
      () => {},
    );
  }, 10_000);

  // ---- daily summary ----
  setInterval(() => {
    const z = zoned(Date.now(), cfg.SUMMARY_TZ);
    if (z.hour !== cfg.SUMMARY_HOUR) return;
    void (async () => {
      // SET NX per day: one summary per day even across restarts
      const first = await redis.set(`${SUMMARY_KEY}:${z.day}`, '1', 'EX', 26 * 3600, 'NX').catch(() => null);
      if (!first) return;
      notify(await pnlReport(24, `📊 Daily summary (24 h to ${z.day} ${String(cfg.SUMMARY_HOUR).padStart(2, '0')}:00 ${cfg.SUMMARY_TZ})`));
    })().catch((e: Error) => log(`[tg] summary failed: ${e.message}`));
  }, 60_000);

  // ---- commands ----
  const HELP = [
    '/status  engine, guards, paper book',
    '/positions  open paper positions',
    '/pnl  last 24 h (real + shadow lanes)',
    '/sell <symbol|token> <1-100|all>  sell part of an open paper position',
    '/kill  stop NEW entries (exits keep running)',
    '/resume  clear the kill switch',
  ].join('\n');
  async function handle(cmd: string, text: string, chat: string): Promise<string> {
    switch (cmd) {
      case 'start':
      case 'help':
        return `LaunchHunter (PAPER)\n${HELP}`;
      case 'status':
        {
        const k = await redis.get(KILL_KEY).catch(() => null);
        return statusText(await health(), k !== null && k !== '' && k !== '0');
      }
      case 'positions': {
        const [h, d] = await Promise.all([health().catch(() => null), api<{ positions: PositionRow[] }>('/positions?status=open&lane=real')]);
        return positionsText(d.positions, h?.bnbUsd);
      }
      case 'pnl':
        return pnlReport(24, 'PnL, last 24 h');
      case 'sell': {
        const a = parseSell(text);
        if ('error' in a) return a.error;
        const d = await api<{ positions: PositionRow[] }>('/positions?status=open&lane=real');
        const m = matchPosition(d.positions, a.target);
        if ('error' in m) return m.error;
        const r = await sendCommand(redis, { cmd: 'sell', positionId: m.hit.id, pct: a.pct, emergency: false, by: `telegram:${chat}` });
        return r.ok ? `Selling ${a.pct}% of ${m.hit.symbol ?? m.hit.token}: ${r.message}` : `Not sold: ${r.message}`;
      }
      case 'kill':
        await redis.set(KILL_KEY, '1');
        return 'Kill switch ON: no new entries (the engine picks it up within 3 s). Open positions keep their exits. /resume to clear.';
      case 'resume':
        await redis.del(KILL_KEY);
        return 'Kill switch cleared. Other pauses (daily loss, TRAPPED streak, node lag) still apply: see /status.';
      default:
        return `Unknown command.\n${HELP}`;
    }
  }

  await tg
    .setCommands([
      { command: 'status', description: 'Engine, guards, paper book' },
      { command: 'positions', description: 'Open paper positions' },
      { command: 'pnl', description: 'Last 24 h PnL' },
      { command: 'sell', description: 'Sell part of a position: /sell PQSP 50' },
      { command: 'kill', description: 'Stop new entries' },
      { command: 'resume', description: 'Clear the kill switch' },
    ])
    .catch((e: Error) => log(`[tg] setMyCommands: ${e.message}`));
  log(`[tg] running · ${chats.size} allowed chat(s) · summary ${String(cfg.SUMMARY_HOUR).padStart(2, '0')}:00 ${cfg.SUMMARY_TZ}`);
  notify('ℹ️ LaunchHunter alerts online. /help for commands.');

  let offset = 0;
  for (;;) {
    let updates;
    try {
      updates = await tg.getUpdates(offset);
    } catch (e) {
      log(`[tg] getUpdates: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 5_000));
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      const m = u.message;
      if (!m) continue;
      const chat = String(m.chat.id);
      if (!chats.has(chat)) {
        log(`[tg] ignored a message from chat ${chat} (not in TELEGRAM_ALLOWED_CHAT_IDS)`);
        continue;
      }
      const cmd = commandOf(m.text);
      if (!cmd) continue;
      log(`[tg] /${cmd} from ${chat}`);
      const reply = await handle(cmd, m.text ?? '', chat).catch((e: Error) => `Failed: ${tg.redact(e.message)}`);
      await tg.send(chat, reply).catch((e: Error) => log(`[tg] reply failed: ${e.message}`));
    }
  }
}

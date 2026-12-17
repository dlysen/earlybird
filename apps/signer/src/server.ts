/**
 * Signer socket server. Newline-delimited JSON over a unix socket (no TCP: nothing on the network
 * can reach it). Requests:
 *   {"id":1,"method":"address"}            → {"id":1,"ok":true,"result":"0x…"}
 *   {"id":2,"method":"status"}             → spent today, caps (no secrets)
 *   {"id":3,"method":"sign","tx":{…}}      → {"id":3,"ok":true,"result":{"raw":"0x…","hash":"0x…","kind":"buy"}}
 * Refusals answer ok:false with the policy reason. Lines over 64 KB close the connection.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { keccak256, type Hex, type TransactionSerializable } from 'viem';
import { z } from 'zod';
import { applySigned, checkTx, TxRequest, utcDay, type PolicyConfig, type PolicyState } from './policy';

export type TxSigner = { address: `0x${string}`; signTransaction: (tx: TransactionSerializable) => Promise<Hex> };

const Req = z.object({ id: z.union([z.number(), z.string()]), method: z.enum(['address', 'status', 'sign']), tx: z.unknown().optional() });

const MAX_LINE = 64 * 1024;

export function toSerializable(t: TxRequest): TransactionSerializable {
  const base = { chainId: t.chainId, nonce: t.nonce, to: t.to as `0x${string}`, data: t.data as Hex, value: BigInt(t.value), gas: BigInt(t.gas) };
  return t.type === 'legacy'
    ? { ...base, type: 'legacy', gasPrice: BigInt(t.gasPrice!) }
    : { ...base, type: 'eip1559', maxFeePerGas: BigInt(t.maxFeePerGas!), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas!) };
}

export class SignerServer {
  private state: PolicyState;
  private server?: Server;
  private queue: Promise<unknown> = Promise.resolve(); // one sign at a time: the caps can't race
  signed = 0;
  refused = 0;

  constructor(
    private readonly signer: TxSigner,
    private readonly cfg: PolicyConfig,
    private readonly opts: { socketPath: string; statePath?: string; log: (m: string) => void },
  ) {
    this.state = this.loadState();
  }

  private loadState(): PolicyState {
    const empty = { day: utcDay(Date.now()), spentWei: 0n, recent: [] };
    if (!this.opts.statePath || !existsSync(this.opts.statePath)) return empty;
    try {
      const j = JSON.parse(readFileSync(this.opts.statePath, 'utf8')) as { day: string; spentWei: string };
      return { day: j.day, spentWei: BigInt(j.spentWei), recent: [] };
    } catch {
      // fail closed: an unreadable record must not reset the daily cap
      this.opts.log('[signer] state file unreadable: no tips or refunds until the next UTC day (buys without tip and sells still allowed)');
      return { ...empty, spentWei: this.cfg.maxDailyValueWei };
    }
  }

  private saveState(): void {
    if (!this.opts.statePath) return;
    const tmp = `${this.opts.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ day: this.state.day, spentWei: this.state.spentWei.toString() }), { mode: 0o600 });
    renameSync(tmp, this.opts.statePath);
  }

  status() {
    const today = utcDay(Date.now());
    return {
      address: this.signer.address,
      chainId: this.cfg.chainId,
      executor: this.cfg.executor,
      coldWallet: this.cfg.coldWallet,
      day: today,
      spentTodayWei: (this.state.day === today ? this.state.spentWei : 0n).toString(),
      maxDailyValueWei: this.cfg.maxDailyValueWei.toString(),
      maxTipWei: this.cfg.maxTipWei.toString(),
      maxRefundWei: this.cfg.maxRefundWei.toString(),
      maxUsersPerLot: this.cfg.maxUsersPerLot,
      signed: this.signed,
      refused: this.refused,
    };
  }

  /** Handle one request line; exported for tests. */
  async handle(line: string): Promise<string> {
    let id: number | string = 0;
    try {
      const r = Req.parse(JSON.parse(line));
      id = r.id;
      if (r.method === 'address') return JSON.stringify({ id, ok: true, result: this.signer.address });
      if (r.method === 'status') return JSON.stringify({ id, ok: true, result: this.status() });
      const tx = TxRequest.safeParse(r.tx);
      if (!tx.success) {
        this.refused++;
        this.opts.log(`[signer] REFUSED malformed tx: ${tx.error.issues.map((i) => i.path.join('.') || i.message).join(', ')}`);
        return JSON.stringify({ id, ok: false, error: 'malformed tx' });
      }
      return JSON.stringify(await this.serial(() => this.sign(id, tx.data)));
    } catch (e) {
      return JSON.stringify({ id, ok: false, error: e instanceof SyntaxError ? 'invalid json' : 'bad request' });
    }
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const p = this.queue.then(f, f);
    this.queue = p.catch(() => {});
    return p;
  }

  private async sign(id: number | string, tx: TxRequest) {
    const now = Date.now();
    const v = checkTx(tx, this.cfg, this.state, now);
    if (!v.ok) {
      this.refused++;
      this.opts.log(`[signer] REFUSED nonce ${tx.nonce}: ${v.reason}`);
      return { id, ok: false, error: v.reason };
    }
    // count it before signing: a crash after signing must not free the cap
    this.state = applySigned(this.state, v, now);
    this.saveState();
    const raw = await this.signer.signTransaction(toSerializable(tx));
    const hash = keccak256(raw);
    this.signed++;
    this.opts.log(`[signer] signed ${v.kind} nonce ${tx.nonce} ${v.summary} → ${hash}`);
    return { id, ok: true, result: { raw, hash, kind: v.kind } };
  }

  listen(): Promise<void> {
    const path = this.opts.socketPath;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) unlinkSync(path); // stale socket from a previous run
    this.server = createServer((sock) => this.connection(sock));
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(path, () => {
        chmodSync(path, 0o660); // owner + group (the engine container runs as the same uid)
        resolve();
      });
    });
  }

  private connection(sock: Socket): void {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE && !buf.includes('\n')) return void sock.destroy();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        void this.handle(line).then((out) => sock.writable && sock.write(`${out}\n`));
      }
    });
  }

  close(): Promise<void> {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

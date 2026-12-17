/**
 * Client for the signer socket (apps/signer). The engine never sees the key: it sends an unsigned
 * tx and gets back a raw signed tx, or the policy's refusal. Reconnects on demand.
 */
import { connect, type Socket } from 'node:net';
import type { Hex } from 'viem';

export type UnsignedTx = {
  type: 'legacy' | 'eip1559';
  chainId: number;
  nonce: number;
  to: `0x${string}`;
  data: Hex;
  value: bigint;
  gas: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
};

export type Signed = { raw: Hex; hash: Hex; kind: string };

export class SignerRefused extends Error {
  override readonly name = 'SignerRefused';
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class SignerClient {
  private sock?: Socket;
  private connecting?: Promise<Socket>;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buf = '';

  constructor(
    private readonly path: string,
    private readonly timeoutMs = 3_000,
  ) {}

  private conn(): Promise<Socket> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve(this.sock);
    this.connecting ??= new Promise<Socket>((resolve, reject) => {
      const s = connect(this.path);
      s.setEncoding('utf8');
      s.once('connect', () => {
        this.sock = s;
        this.connecting = undefined;
        resolve(s);
      });
      s.once('error', (e) => {
        this.connecting = undefined;
        reject(new Error(`signer socket: ${(e as NodeJS.ErrnoException).code ?? e.message}`));
      });
      s.on('data', (d: string) => this.onData(d));
      s.on('close', () => {
        this.sock = undefined;
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('signer socket closed'));
          this.pending.delete(id);
        }
      });
    });
    return this.connecting;
  }

  private onData(d: string): void {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      let m: { id: number; ok: boolean; result?: unknown; error?: string };
      try {
        m = JSON.parse(line) as typeof m;
      } catch {
        continue;
      }
      const p = this.pending.get(m.id);
      if (!p) continue;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.result);
      else p.reject(new SignerRefused(m.error ?? 'refused'));
    }
  }

  private async request<T>(method: string, extra: Record<string, unknown> = {}): Promise<T> {
    const s = await this.conn();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`signer ${method} timed out`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      s.write(`${JSON.stringify({ id, method, ...extra })}\n`);
    });
  }

  address(): Promise<`0x${string}`> {
    return this.request('address');
  }

  status(): Promise<Record<string, unknown>> {
    return this.request('status');
  }

  /** Throws SignerRefused with the policy reason when the signer says no. */
  sign(tx: UnsignedTx): Promise<Signed> {
    const wire = {
      type: tx.type,
      chainId: tx.chainId,
      nonce: tx.nonce,
      to: tx.to,
      data: tx.data,
      value: tx.value.toString(),
      gas: tx.gas.toString(),
      ...(tx.gasPrice !== undefined ? { gasPrice: tx.gasPrice.toString() } : {}),
      ...(tx.maxFeePerGas !== undefined ? { maxFeePerGas: tx.maxFeePerGas.toString() } : {}),
      ...(tx.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString() } : {}),
    };
    return this.request('sign', { tx: wire });
  }

  close(): void {
    this.sock?.destroy();
  }
}

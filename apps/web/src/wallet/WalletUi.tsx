// EarlyBird wallet UI for the dashboard (from apps/user): connect, the user's own setup cards
// (approve USDT, risk, gas credit, account) and their own positions with exit.
import { CircleDollarSign, Fuel, Gauge, LogOut, QrCode, ShieldCheck, Wallet } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { type Address, maxUint256, parseEther, parseUnits } from 'viem';
import { useAccount, useBalance, useChainId, useConnect, useDisconnect, usePublicClient, useReadContract, useSwitchChain } from 'wagmi';
import { BSC } from '@lh/chain';
import { Badge, Button, Card, Field, Input, Notice, Stat, Switch, cx } from '../components/ui';
import { useUi } from '../components/Ui';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api } from '../lib/api';
import { ABI, CHAIN, CHAIN_ID, DEV_ACCOUNT, ERC20_ABI, EXECUTOR, EXPLORER } from './config';
import { type Position, type UserState, errText, usePositions, useSafeWrite, useTx, useUserState } from './hooks';
import { LIMITS, fmt, maxTradesFor, pct, short, skipText, tradeSize, tradesFor, validConfig, withSlippage, worstDay } from './math';

type Toaster = (m: string, tone?: 'success' | 'danger') => void;
const EXIT_SLIPPAGE_BPS = 300;

function Sheet({ open, onClose, label, children }: { open: boolean; onClose: () => void; label: string; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [open, onClose]);
  return createPortal(
    <>
      <div className={cx('backdrop', open && 'is-open')} onClick={onClose} />
      <div className={cx('sheet sheet-floating', open && 'is-open')} role="dialog" aria-modal="true" aria-label={label} aria-hidden={!open} inert={!open}>
        <div className="sheet-grip" />
        {children}
      </div>
    </>,
    document.body,
  );
}

export function ConnectButton() {
  const { address, isConnected } = useAccount();
  const { connectors, connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (isConnected) setOpen(false);
  }, [isConnected]);

  if (isConnected)
    return (
      <Button size="sm" variant="soft" onClick={() => disconnect()} aria-label="Disconnect wallet">
        <span className="num">{short(address)}</span>
        <LogOut className="size-3.5" />
      </Button>
    );

  const hasInjected = typeof window !== 'undefined' && 'ethereum' in window;
  const close = () => setOpen(false);
  // EIP-6963 lists each detected wallet by name; the generic "injected" entry is only a fallback
  const detected = connectors.filter((c) => c.type === 'injected' && c.id !== 'injected');
  const list = connectors.filter((c) => !(c.id === 'injected' && detected.length > 0));
  return (
    <>
      <Button size="sm" variant="primary" busy={isPending} onClick={() => setOpen(true)}>
        <Wallet className="size-4" /> Connect
      </Button>
      <Sheet open={open} onClose={close} label="Connect a wallet">
        <div className="space-y-3 px-5 pb-2 pt-3">
          <h3 className="text-lg font-extrabold">Connect a wallet</h3>
          {list.map((c) => {
            const kind = c.type === 'mock' ? 'mock' : c.type === 'walletConnect' ? 'wc' : 'injected';
            const disabled = kind === 'injected' && !hasInjected;
            const title = kind === 'mock' ? 'Test wallet (anvil)' : kind === 'wc' ? 'WalletConnect' : c.id === 'injected' ? 'Browser wallet' : c.name;
            const sub =
              kind === 'mock'
                ? short(DEV_ACCOUNT)
                : kind === 'wc'
                  ? 'Scan with Trust, MetaMask, Binance Web3 or any phone wallet'
                  : hasInjected
                    ? 'MetaMask, Trust, OKX, Binance Web3…'
                    : 'No wallet found in this browser';
            return (
              <button
                key={c.uid}
                type="button"
                disabled={disabled}
                className="list-item w-full rounded-2xl border border-line text-left disabled:opacity-50"
                onClick={() => {
                  if (kind === 'wc') close(); // its own QR / wallet-list modal takes over
                  connect({ connector: c, chainId: CHAIN.id });
                }}
              >
                <span className="icon-box tone-brand">{kind === 'wc' ? <QrCode /> : <Wallet />}</span>
                <span className="min-w-0 flex-1">
                  <span className="block font-bold">{title}</span>
                  <span className="block text-[12px] text-muted">{sub}</span>
                </span>
              </button>
            );
          })}
          {!hasInjected && !list.some((c) => c.type === 'walletConnect') && (
            <p className="text-[12.5px] text-muted">On a phone, open this page inside your wallet app&apos;s browser (MetaMask, Trust Wallet, Binance Web3).</p>
          )}
          {error && <Notice tone="danger">{errText(error)}</Notice>}
          <Button block onClick={close}>
            Close
          </Button>
        </div>
      </Sheet>
    </>
  );
}

export function WrongChain() {
  const { switchChain, isPending, error } = useSwitchChain();
  return (
    <div className="section">
      <Card title="Wrong network">
        <p className="mb-4 text-[13.5px] text-muted">EarlyBird runs on {CHAIN.name}. Switch your wallet to continue.</p>
        <Button variant="primary" busy={isPending} onClick={() => switchChain({ chainId: CHAIN.id })}>
          Switch to {CHAIN.name}
        </Button>
        {error && (
          <div className="mt-3">
            <Notice tone="danger">{errText(error)}</Notice>
          </div>
        )}
      </Card>
    </div>
  );
}

type Run = ReturnType<typeof useTx>['run'];
type Busy = string | null;

function StepCard({ n, title, done, children, subtitle }: { n: number; title: string; done: boolean; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <Card
      title={
        <span className="flex items-center gap-2.5">
          <span className={cx('grid size-7 place-items-center rounded-full text-[13px] font-extrabold', done ? 'tone-ok' : 'tone-brand')}>{done ? '✓' : n}</span>
          {title}
        </span>
      }
      subtitle={subtitle}
      actions={done ? <Badge tone="ok">Done</Badge> : undefined}
    >
      {children}
    </Card>
  );
}

function ApproveStep({ s, done, run, busy }: { s: UserState; done: boolean; run: Run; busy: Busy }) {
  const writeContractAsync = useSafeWrite();
  const [mode, setMode] = useState<'unlimited' | 'custom'>('unlimited');
  const [amount, setAmount] = useState('100');
  let custom: bigint | null = null;
  try {
    custom = parseUnits(amount || '0', 18);
  } catch {
    custom = null;
  }
  const value = mode === 'unlimited' ? maxUint256 : custom;
  const approve = () =>
    run('approve', 'Approve USDT', () => writeContractAsync({ address: s.usdt!, abi: ERC20_ABI, functionName: 'approve', args: [EXECUTOR!, value!] }));

  return (
    <StepCard
      n={1}
      title="Approve USDT"
      done={done}
      subtitle={s.allowance === undefined ? '' : s.allowance >= maxUint256 / 2n ? 'Approved: unlimited' : `Approved: ${fmt(s.allowance, 18, 2)} USDT`}
    >
      <p className="mb-3 text-[13px] text-muted">
        The contract can only take your risk share per trade, within your daily limit, and never below the {fmt(s.floor, 18, 0)} USDT floor. A fixed amount runs out as trades use it.
      </p>
      <div className="segmented mb-3" role="tablist">
        {(['unlimited', 'custom'] as const).map((m) => (
          <button key={m} type="button" role="tab" aria-selected={mode === m} className={cx(mode === m && 'is-active bg-surface shadow-soft')} onClick={() => setMode(m)}>
            {m === 'unlimited' ? 'Unlimited' : 'Fixed amount'}
          </button>
        ))}
      </div>
      {mode === 'custom' && (
        <Field label="USDT the contract may use" htmlFor="appr" error={custom === null ? 'Enter a number' : undefined}>
          <Input id="appr" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
        </Field>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" busy={busy === 'approve'} disabled={!s.usdt || value === null || !!busy} onClick={approve}>
          {done ? 'Update approval' : 'Approve USDT'}
        </Button>
        {s.allowance !== undefined && s.allowance > 0n && (
          <Button
            variant="ghost"
            disabled={!!busy}
            busy={busy === 'revoke'}
            onClick={() => run('revoke', 'Revoke approval', () => writeContractAsync({ address: s.usdt!, abi: ERC20_ABI, functionName: 'approve', args: [EXECUTOR!, 0n] }))}
          >
            Revoke
          </Button>
        )}
      </div>
    </StepCard>
  );
}

function RiskStep({ s, run, busy }: { s: UserState; run: Run; busy: Busy }) {
  const writeContractAsync = useSafeWrite();
  const [risk, setRisk] = useState(100);
  const [trades, setTrades] = useState(10);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched && s.account && s.account.riskBps > 0) {
      setRisk(s.account.riskBps);
      setTrades(s.account.maxTradesPerDay);
    }
  }, [s.account, touched]);
  const cap = maxTradesFor(risk);
  const t = Math.min(trades, cap);
  const err = validConfig(risk, t);
  const bal = s.usdtBal ?? 0n;
  const floor = s.floor ?? 10n * 10n ** 18n;
  const per = tradeSize(bal, risk, floor);
  const worst = worstDay(bal, risk, t, floor);
  const same = s.account?.riskBps === risk && s.account?.maxTradesPerDay === t && s.account.active;

  return (
    <StepCard n={2} title="Set your risk" done={s.joined} subtitle={s.joined ? `Saved: ${pct(s.account!.riskBps)} a trade, up to ${s.account!.maxTradesPerDay} a day` : ''}>
      <Field label={`Risk per trade: ${pct(risk)}`} htmlFor="risk" hint={`Each trade uses ${fmt(per, 18, 2)} USDT of your ${fmt(bal, 18, 2)} USDT now.`}>
        <input
          id="risk"
          type="range"
          className="range"
          min={LIMITS.minRiskBps}
          max={LIMITS.maxRiskBps}
          step={10}
          value={risk}
          onChange={(e) => {
            setTouched(true);
            setRisk(Number(e.target.value));
          }}
        />
      </Field>
      <div className="mt-3">
        <Field label={`Trades a day: ${t}`} htmlFor="trades" hint={`At ${pct(risk)} the most is ${cap} a day (risk × trades ≤ 30 %).`}>
          <input
            id="trades"
            type="range"
            className="range"
            min={1}
            max={cap}
            step={1}
            value={t}
            onChange={(e) => {
              setTouched(true);
              setTrades(Number(e.target.value));
            }}
          />
        </Field>
      </div>
      <div className="mt-3 rounded-2xl bg-surface-2 p-3 text-[12.5px]">
        <div className="flex justify-between">
          <span className="text-muted">Per trade</span>
          <span className="num font-bold">{fmt(per, 18, 2)} USDT</span>
        </div>
        <div className="mt-1 flex justify-between">
          <span className="text-muted">Worst day (every trade to zero)</span>
          <span className="num font-bold">{fmt(worst, 18, 2)} USDT</span>
        </div>
      </div>
      {err && (
        <div className="mt-3">
          <Notice tone="warn">{err}</Notice>
        </div>
      )}
      <div className="mt-3">
        <Button
          variant="primary"
          busy={busy === 'configure'}
          disabled={!!err || !!busy || same}
          onClick={() => run('configure', 'Save risk', () => writeContractAsync({ address: EXECUTOR!, abi: ABI, functionName: 'configure', args: [risk, t] }))}
        >
          {s.joined ? (same ? 'Saved' : s.account?.active ? 'Save changes' : 'Save and resume') : 'Save and start'}
        </Button>
      </div>
    </StepCard>
  );
}

function GasStep({ s, done, run, busy }: { s: UserState; done: boolean; run: Run; busy: Busy }) {
  const writeContractAsync = useSafeWrite();
  const [amt, setAmt] = useState('0.01');
  let wei: bigint | null = null;
  try {
    wei = parseEther(amt || '0');
  } catch {
    wei = null;
  }
  const fee = s.fee ?? 0n;
  const buys = wei ? tradesFor(wei, fee) : 0n;
  const tooMuch = wei !== null && s.bnb !== undefined && wei > s.bnb;

  return (
    <StepCard n={3} title="Add gas credit" done={done} subtitle={`${s.tradesLeft?.toString() ?? '—'} trades left · ${fmt(fee, 18, 6)} BNB a trade`}>
      <p className="mb-3 text-[13px] text-muted">
        BNB you send pays the network fee for your trades. One trade (a buy and all of its sells) costs {fmt(fee, 18, 6)} BNB, charged only when a buy goes through.
      </p>
      <div className="mb-2 flex flex-wrap gap-2">
        {['0.005', '0.01', '0.05'].map((v) => (
          <button key={v} type="button" className={cx('chip', amt === v && 'is-active tone-brand')} onClick={() => setAmt(v)}>
            {v} BNB
          </button>
        ))}
      </div>
      <Field
        label="BNB to add"
        htmlFor="gas"
        error={wei === null ? 'Enter a number' : tooMuch ? 'More than your BNB balance' : undefined}
        hint={`≈ ${buys.toString()} more trades. Wallet: ${fmt(s.bnb, 18, 4)} BNB (keep some for your own approvals).`}
      >
        <Input id="gas" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value.trim())} />
      </Field>
      <div className="mt-3">
        <Button
          variant="primary"
          busy={busy === 'gas'}
          disabled={!wei || tooMuch || !!busy}
          onClick={() => run('gas', 'Add gas credit', () => writeContractAsync({ address: EXECUTOR!, abi: ABI, functionName: 'depositGas', value: wei! }))}
        >
          Add {amt || '0'} BNB
        </Button>
      </div>
    </StepCard>
  );
}

// ------------------------------------------------------------------ positions

function Positions({ positions, loading, error, run, busy, toast }: { positions: Position[]; loading: boolean; error: unknown; run: Run; busy: Busy; toast: Toaster }) {
  const [exit, setExit] = useState<Position | null>(null);
  const { address } = useAccount();
  // the bot's position page for each lot (read-only for members), from the API's trade history
  const hist = useQuery({ queryKey: ['userHistory', address], queryFn: () => api.userHistory(address!, CHAIN_ID), enabled: !!address && CHAIN_ID !== 31337 && positions.length > 0, refetchInterval: 30_000 });
  const posOf = new Map((hist.data?.lots ?? []).map((l) => [l.lotId, l.positionId ?? null]));
  return (
    <Card title="Your open positions" subtitle="Your share of each pooled trade. The bot sells at its targets or stop; you can exit any time." flush>
      {!!error && (
        <div className="px-5 pb-3">
          <Notice tone="warn">Could not refresh your positions{positions.length ? ' (showing the last known list)' : ''}: {errText(error)}</Notice>
        </div>
      )}
      {loading && positions.length === 0 ? (
        <p className="px-5 pb-5 text-[13px] text-muted">Loading…</p>
      ) : positions.length === 0 ? (
        error ? null : <p className="px-5 pb-5 text-[13px] text-muted">No open positions. When the bot buys a launch for you it shows here.</p>
      ) : (
        <ul className="list">
          {positions.map((p) => (
            <li key={`${p.lotId}`} className="list-item">
              <span className="icon-box tone-brand text-[12px] font-extrabold">{p.symbol.slice(0, 3)}</span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-bold">
                  {p.symbol} <span className="text-[12px] font-semibold text-muted">· lot #{p.lotId.toString()}</span>
                </p>
                <p className="num truncate text-[12px] text-muted">
                  {fmt(p.tokens, p.decimals, 4)} tokens · {p.users} {p.users === 1 ? 'user' : 'users'}
                </p>
              </div>
              {posOf.get(p.lotId.toString()) && (
                <Link to={`/position/${posOf.get(p.lotId.toString())}`} className="btn btn-ghost btn-sm">
                  Details
                </Link>
              )}
              <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setExit(p)}>
                Exit
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ExitSheet p={exit} onClose={() => setExit(null)} run={run} busy={busy} toast={toast} />
    </Card>
  );
}

function ExitSheet({ p, onClose, run, busy, toast }: { p: Position | null; onClose: () => void; run: Run; busy: Busy; toast: Toaster }) {
  const client = usePublicClient();
  const { address } = useAccount();
  const writeContractAsync = useSafeWrite();
  const [quote, setQuote] = useState<bigint | null>(null);
  const [qErr, setQErr] = useState<string | null>(null);
  const [confirmAbandon, setConfirmAbandon] = useState(false);

  useEffect(() => {
    setQuote(null);
    setQErr(null);
    setConfirmAbandon(false);
    if (!p || !client || !address) return;
    let live = true;
    // dry-run the exit from the user's wallet: the exact USDT it would pay right now
    client
      .simulateContract({ address: EXECUTOR!, abi: ABI, functionName: 'exitMine', args: [p.lotId, BigInt(p.idx), 0n], account: address as Address })
      .then((r) => live && setQuote(r.result))
      .catch((e) => live && setQErr(errText(e)));
    return () => {
      live = false;
    };
  }, [p, client, address]);

  const minOut = quote !== null ? withSlippage(quote, EXIT_SLIPPAGE_BPS) : 0n;
  const doExit = async () => {
    if (!p) return;
    const ok = await run('exit', `Exit ${p.symbol}`, () =>
      writeContractAsync({ address: EXECUTOR!, abi: ABI, functionName: 'exitMine', args: [p.lotId, BigInt(p.idx), minOut] }),
    );
    if (ok) onClose();
  };
  const doAbandon = async () => {
    if (!p) return;
    const ok = await run('abandon', `Write off ${p.symbol}`, () => writeContractAsync({ address: EXECUTOR!, abi: ABI, functionName: 'abandon', args: [p.lotId, BigInt(p.idx)] }));
    if (ok) {
      toast('Position written off. Its tokens stay with the remaining holders.');
      onClose();
    }
  };

  const open = !!p;
  return (
    <>
      <Sheet open={open} onClose={onClose} label="Exit position">
        {p && (
          <div className="space-y-3 px-5 pb-2 pt-3">
            <h3 className="text-lg font-extrabold">Exit {p.symbol}</h3>
            <p className="text-[13px] text-muted">Sells your share of lot #{p.lotId.toString()} now and sends the USDT to your wallet.</p>
            <div className="rounded-2xl bg-surface-2 p-3 text-[13px]">
              <div className="flex justify-between">
                <span className="text-muted">Your tokens</span>
                <span className="num font-bold">{fmt(p.tokens, p.decimals, 4)}</span>
              </div>
              <div className="mt-1 flex justify-between">
                <span className="text-muted">You get now (estimate)</span>
                <span className="num font-bold">{quote !== null ? `${fmt(quote, 18, 4)} USDT` : qErr ? '—' : '…'}</span>
              </div>
              <div className="mt-1 flex justify-between">
                <span className="text-muted">Minimum ({pct(EXIT_SLIPPAGE_BPS)} slippage)</span>
                <span className="num font-bold">{quote !== null ? `${fmt(minOut, 18, 4)} USDT` : '—'}</span>
              </div>
            </div>
            {qErr && <Notice tone="warn">Selling would fail right now: {qErr}</Notice>}
            <Button block variant="primary" busy={busy === 'exit'} disabled={quote === null || !!busy} onClick={doExit}>
              Exit now
            </Button>
            {qErr &&
              (confirmAbandon ? (
                <Button block variant="danger" busy={busy === 'abandon'} disabled={!!busy} onClick={doAbandon}>
                  Yes, write it off (cannot be undone)
                </Button>
              ) : (
                <Button block variant="ghost" onClick={() => setConfirmAbandon(true)}>
                  Can&apos;t sell? Write this position off
                </Button>
              ))}
            <Button block onClick={onClose}>
              Close
            </Button>
          </div>
        )}
      </Sheet>
    </>
  );
}

function ClaimCard({ amount, run, busy }: { amount: bigint; run: Run; busy: Busy }) {
  const writeContractAsync = useSafeWrite();
  return (
    <Card title="USDT waiting for you" subtitle="A payout could not be sent to your wallet earlier.">
      <div className="flex items-center justify-between gap-3">
        <span className="num text-[20px] font-extrabold">{fmt(amount, 18, 4)} USDT</span>
        <Button variant="primary" busy={busy === 'claim'} disabled={!!busy} onClick={() => run('claim', 'Claim USDT', () => writeContractAsync({ address: EXECUTOR!, abi: ABI, functionName: 'claim' }))}>
          Claim
        </Button>
      </div>
    </Card>
  );
}

function AccountCard({ s, run, busy }: { s: UserState; run: Run; busy: Busy }) {
  const writeContractAsync = useSafeWrite();
  const a = s.account;
  if (!s.joined || !a) return null;
  const windowOpen = a.windowStart > 0 && Date.now() / 1000 < a.windowStart + 86_400;
  return (
    <Card title="Auto-trading" subtitle={a.active ? 'On: the bot includes you in new trades.' : 'Paused: no new buys for you. Open positions still sell.'}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-[13.5px] font-bold">{a.active ? 'On' : 'Paused'}</span>
        <Switch
          label="Auto-trading"
          checked={a.active}
          disabled={!!busy}
          onChange={(e) => {
            const on = e.target.checked;
            void run('active', on ? 'Resume trading' : 'Pause trading', () => writeContractAsync({ address: EXECUTOR!, abi: ABI, functionName: 'setActive', args: [on] }));
          }}
        />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 text-[12.5px]">
        <div className="rounded-2xl bg-surface-2 p-3">
          <p className="text-muted">Trades so far</p>
          <p className="num text-[16px] font-extrabold">{a.trades.toString()}</p>
        </div>
        <div className="rounded-2xl bg-surface-2 p-3">
          <p className="text-muted">Today</p>
          <p className="num text-[16px] font-extrabold">
            {windowOpen ? a.tradesInWindow : 0} / {a.maxTradesPerDay}
          </p>
        </div>
      </div>
    </Card>
  );
}


// ------------------------------------------------------------------ dashboard composites

/** The dashboard's toasts in the shape the wallet code expects. */
function useToaster(): Toaster {
  const { toast } = useUi();
  return (m, tone) => toast(m, tone ?? 'dark');
}

/** Renders children only for a connected wallet on the right chain with an executor configured. */
export function WalletGate({ title, why, children }: { title: string; why: string; children: ReactNode }) {
  const { isConnected } = useAccount();
  const chainId = useChainId();
  if (!EXECUTOR) return <WalletOnly />;
  if (!isConnected)
    return (
      <Card title={title}>
        <p className="mb-4 text-[13.5px] text-muted">{why}</p>
        <ConnectButton />
      </Card>
    );
  if (chainId !== CHAIN.id) return <WrongChain />;
  return <>{children}</>;
}

function TxBanner({ phase, cancel }: { phase: 'wallet' | 'block' | null; cancel: () => void }) {
  if (!phase) return null;
  return (
    <Notice tone="info">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {phase === 'wallet'
            ? 'Waiting for your wallet. Confirm the request there (check your phone if you used WalletConnect).'
            : `Sent. Waiting for it to show on ${CHAIN.name}…`}
        </span>
        <Button size="sm" onClick={cancel}>
          Stop waiting
        </Button>
      </div>
    </Notice>
  );
}

/** The user's own setup: status, approve USDT, risk, gas credit, account switch, claim. */
export function MyAccount() {
  const toast = useToaster();
  const s = useUserState();
  const { run, busy, phase, cancel } = useTx(toast);
  const approved = s.allowance !== undefined && s.nextSize !== undefined && s.allowance >= (s.nextSize > 0n ? s.nextSize : 1n);
  const funded = (s.tradesLeft ?? 0n) > 0n;
  const ready = s.skip === 0;
  return (
    <div className="space-y-3">
      {s.error && <Notice tone="danger">Could not read the contract: {errText(s.error)}</Notice>}
      {s.paused && <Notice tone="warn">New buys are paused by the operator. Sells and your own exits keep working.</Notice>}
      <TxBanner phase={phase} cancel={cancel} />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Wallet USDT" value={fmt(s.usdtBal, 18, 2)} sub={`Floor ${fmt(s.floor, 18, 0)} USDT stays`} icon={<CircleDollarSign />} tone="brand" />
        <Stat label="Trades left" value={s.tradesLeft?.toString() ?? '—'} sub={`Gas credit ${fmt(s.account?.gasCredit, 18, 5)} BNB`} icon={<Fuel />} tone={funded ? 'ok' : 'warn'} />
        <Stat label="Next trade" value={s.nextSize ? `${fmt(s.nextSize, 18, 2)} USDT` : '—'} sub={s.account?.riskBps ? `${pct(s.account.riskBps)} of wallet` : 'Set your risk'} icon={<Gauge />} />
        <Stat
          label="Status"
          value={<span className="text-[15px]">{ready ? 'Ready' : s.joined ? 'Waiting' : 'Not set up'}</span>}
          sub={s.skip !== undefined ? skipText(s.skip) : ''}
          icon={<ShieldCheck />}
          tone={ready ? 'ok' : 'warn'}
        />
      </div>
      <div className="grid gap-3 lg:grid-cols-3">
        <ApproveStep s={s} done={approved} run={run} busy={busy} />
        <RiskStep s={s} run={run} busy={busy} />
        <GasStep s={s} done={funded} run={run} busy={busy} />
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <AccountCard s={s} run={run} busy={busy} />
        {!!s.claimable && s.claimable > 0n && <ClaimCard amount={s.claimable} run={run} busy={busy} />}
      </div>
    </div>
  );
}

/** The user's own share of each open pooled trade, with exit / write-off. */
export function MyPositions() {
  const toast = useToaster();
  const s = useUserState();
  const { run, busy, phase, cancel } = useTx(toast);
  const { positions, loading, error } = usePositions(s.lotCount);
  return (
    <div className="space-y-3">
      <TxBanner phase={phase} cancel={cancel} />
      <Positions positions={positions} loading={loading} error={error} run={run} busy={busy} toast={toast} />
    </div>
  );
}

/** Paper phase (no EarlyBird contract on this network yet): connect, see the wallet's BNB and USDT. */
function WalletOnly() {
  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const onChain = isConnected && chainId === CHAIN.id;
  const bnb = useBalance({ address, chainId: CHAIN.id, query: { enabled: onChain, refetchInterval: 15_000 } });
  const usdt = useReadContract({
    address: BSC.USDT as Address,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: address ? [address] : undefined,
    chainId: CHAIN.id,
    query: { enabled: onChain && !!address, refetchInterval: 15_000 },
  });
  const soon = (
    <p className="text-[13px] text-muted">
      Accounts (approve USDT, set your risk, add gas credit) open when the EarlyBird contract goes live on {CHAIN.name}. Until then the bot
      paper-trades real launches with no money involved.
    </p>
  );
  if (!isConnected)
    return (
      <Card title="Your wallet">
        <p className="mb-4 text-[13.5px] text-muted">Connect to see your BNB and USDT balance on {CHAIN.name}.</p>
        <ConnectButton />
        <div className="mt-4">{soon}</div>
      </Card>
    );
  if (chainId !== CHAIN.id) return <WrongChain />;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Stat label="BNB" value={bnb.data ? fmt(bnb.data.value, 18, 4) : '–'} sub={address ? short(address) : ''} icon={<Fuel />} />
        <Stat label="USDT" value={usdt.data !== undefined ? fmt(usdt.data as bigint, 18, 2) : '–'} sub={`on ${CHAIN.name}`} icon={<CircleDollarSign />} />
      </div>
      <Card title="EarlyBird accounts open soon">{soon}</Card>
    </div>
  );
}

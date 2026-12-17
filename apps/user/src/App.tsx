// EarlyBird user page: connect, approve USDT, set risk, add gas credit, watch and exit positions.
import {
  ArrowRightLeft,
  BadgeCheck,
  Bird,
  CircleDollarSign,
  Fuel,
  Gauge,
  LogOut,
  Moon,
  QrCode,
  ShieldCheck,
  Sun,
  SunMoon,
  Wallet,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { type Address, maxUint256, parseEther, parseUnits } from 'viem';
import { useAccount, useChainId, useConnect, useDisconnect, usePublicClient, useSwitchChain } from 'wagmi';
import { Badge, Button, Card, Field, Input, Notice, Stat, Switch, cx } from './components/ui';
import { ABI, CHAIN, DEV_ACCOUNT, ERC20_ABI, EXECUTOR, EXPLORER } from './lib/config';
import { type Position, type UserState, errText, usePositions, useSafeWrite, useTx, useUserState } from './lib/hooks';
import { LIMITS, fmt, maxTradesFor, pct, short, skipText, tradeSize, tradesFor, validConfig, withSlippage, worstDay } from './lib/math';
import { useThemeState } from './lib/theme';

type Toast = { id: number; message: string; tone?: 'success' | 'danger' | undefined };
type Toaster = (m: string, tone?: 'success' | 'danger') => void;
const EXIT_SLIPPAGE_BPS = 300;

export function App() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toast = useCallback<Toaster>((message, tone) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, message, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'danger' ? 7000 : 4000);
  }, []);
  const s = useUserState();
  const { isConnected } = useAccount();
  const chainId = useChainId();
  const { chainId: walletChain } = useAccount();
  const wrongChain = isConnected && walletChain !== undefined && walletChain !== chainId;

  return (
    <div className="app no-tabbar !max-w-none !shadow-none">
      <Header />
      <main className="page">
        <div className="mx-auto w-full max-w-[1120px] lg:px-4">
          {!EXECUTOR ? (
            <div className="section">
              <Notice tone="danger">This build has no executor address (VITE_EXECUTOR_ADDRESS). Nothing to connect to.</Notice>
            </div>
          ) : !isConnected ? (
            <Landing />
          ) : wrongChain ? (
            <WrongChain />
          ) : (
            <Dashboard s={s} toast={toast} />
          )}
          <Footer />
        </div>
      </main>
      <div className="toast-root" aria-live="polite">
        {toasts.map((x) => (
          <div key={x.id} className={cx('toast', x.tone === 'success' && 'bg-emerald-600 text-white', x.tone === 'danger' && 'bg-rose-600 text-white')} role="status">
            <span className="flex-1">{x.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Bottom sheet rendered into <body>: a parent with backdrop-filter would otherwise trap position:fixed. */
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

// ------------------------------------------------------------------ header

function Header() {
  const theme = useThemeState();
  const next = theme.mode === 'dark' ? 'light' : theme.mode === 'light' ? 'auto' : 'dark';
  const Icon = theme.mode === 'dark' ? Moon : theme.mode === 'light' ? Sun : SunMoon;
  return (
    <header className="sticky top-0 z-40 border-b border-line bg-surface/85 backdrop-blur-xl">
      <div className="mx-auto flex h-16 w-full max-w-[1120px] items-center gap-3 px-4 lg:px-8">
        <span className="icon-box bg-brand text-on-brand shadow-glow">
          <Bird />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[16px] font-extrabold leading-tight">EarlyBird</p>
          <p className="truncate text-[11.5px] text-muted">{CHAIN.name}</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" aria-label={`Theme: ${theme.mode}. Switch to ${next}`} onClick={() => theme.setMode(next)}>
          <Icon className="size-4" />
        </button>
        <ConnectButton />
      </div>
    </header>
  );
}

function ConnectButton() {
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

function WrongChain() {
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

// ------------------------------------------------------------------ landing

function Landing() {
  const steps: { icon: ReactNode; title: string; text: string }[] = [
    { icon: <BadgeCheck />, title: 'Approve USDT', text: 'One approval lets the EarlyBird contract use your USDT for trades. Your funds stay in your wallet until a trade.' },
    { icon: <Gauge />, title: 'Set your risk', text: 'Pick how much of your wallet each trade uses (0.1–10 %) and how many trades a day. 100 USDT at 1 % = 1 USDT a trade.' },
    { icon: <Fuel />, title: 'Add gas credit', text: 'Send a little BNB. It pays the network fee for your trades, so you never sign each one.' },
    { icon: <ArrowRightLeft />, title: 'The bot trades', text: 'New BSC launches are screened, bought and sold for profit or at the stop. USDT comes back to your wallet.' },
  ];
  return (
    <>
      <section className="section pb-1 pt-8 text-center lg:pt-14">
        <p className="eyebrow">Automated BSC launch trading</p>
        <h1 className="mx-auto mt-2 max-w-xl text-[30px] font-extrabold leading-tight lg:text-[40px]">Approve once. Set your risk. EarlyBird does the rest.</h1>
        <p className="mx-auto mt-3 max-w-lg text-[14px] text-muted">Keep at least 10 USDT in your wallet and some BNB gas credit. Each trade uses only the share you choose.</p>
        <div className="mt-5 flex justify-center">
          <ConnectButton />
        </div>
      </section>
      <section className="section grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((x, i) => (
          <div key={x.title} className="card card-body">
            <span className="icon-box tone-brand">{x.icon}</span>
            <p className="mt-3 font-extrabold">
              {i + 1}. {x.title}
            </p>
            <p className="mt-1 text-[13px] text-muted">{x.text}</p>
          </div>
        ))}
      </section>
      <section className="section">
        <GoodToKnow />
      </section>
    </>
  );
}

// ------------------------------------------------------------------ dashboard

function Dashboard({ s, toast }: { s: UserState; toast: Toaster }) {
  const { run, busy, phase, cancel } = useTx(toast);
  const { positions, loading: posLoading, error: posError } = usePositions(s.lotCount);
  const approved = s.allowance !== undefined && s.nextSize !== undefined && s.allowance >= (s.nextSize > 0n ? s.nextSize : 1n);
  const funded = (s.tradesLeft ?? 0n) > 0n;
  const ready = s.skip === 0;

  return (
    <>
      {s.error && (
        <div className="section">
          <Notice tone="danger">Could not read the contract: {errText(s.error)}</Notice>
        </div>
      )}
      {s.paused && (
        <div className="section">
          <Notice tone="warn">New buys are paused by the operator. Sells and your own exits keep working.</Notice>
        </div>
      )}
      {phase && (
        <div className="section">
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
        </div>
      )}
      <section className="section grid grid-cols-2 gap-3 lg:grid-cols-4">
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
      </section>

      <div className="grid gap-0 lg:grid-cols-[1.25fr_1fr]">
        <div>
          <section className="section space-y-3">
            <ApproveStep s={s} done={approved} run={run} busy={busy} />
            <RiskStep s={s} run={run} busy={busy} />
            <GasStep s={s} done={funded} run={run} busy={busy} />
          </section>
        </div>
        <div>
          <section className="section space-y-3">
            <Positions positions={positions} loading={posLoading} error={posError} run={run} busy={busy} toast={toast} />
            {!!s.claimable && s.claimable > 0n && <ClaimCard amount={s.claimable} run={run} busy={busy} />}
            <AccountCard s={s} run={run} busy={busy} />
            <GoodToKnow />
          </section>
        </div>
      </div>
    </>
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

function GoodToKnow() {
  return (
    <Card title="Good to know">
      <ul className="list-disc space-y-1.5 pl-4 text-[12.5px] text-muted">
        <li>New launches are high risk. Most go to zero; the stop and the honeypot test-sell limit losses but can&apos;t remove them. Only use money you can lose.</li>
        <li>Every buy test-sells a slice in the same transaction. If the token can&apos;t be sold, the buy is cancelled and costs you nothing.</li>
        <li>The operator picks the tokens and the exit prices. Your risk and daily limit cap what any trade can use, and you can exit or pause at any time.</li>
        <li>Gas credit is held by the operator wallet. Unused credit can be refunded on request.</li>
        <li>Changes to who runs the bot take 48 hours to apply, so you can leave first.</li>
      </ul>
    </Card>
  );
}

function Footer() {
  return (
    <footer className="section pb-10 pt-4 text-center text-[12px] text-muted">
      Contract{' '}
      {EXECUTOR ? (
        <a className="font-semibold text-brand underline-offset-2 hover:underline" href={`${EXPLORER}/address/${EXECUTOR}`} target="_blank" rel="noreferrer">
          {short(EXECUTOR)}
        </a>
      ) : (
        '—'
      )}{' '}
      on {CHAIN.name}
    </footer>
  );
}

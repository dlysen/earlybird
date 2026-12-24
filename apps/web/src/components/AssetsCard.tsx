// Admin: manage the money around the bot. Hot wallet -> cold wallet sweeps go through the API token,
// the engine and the signer (which only ever pays the cold wallet). Contract controls (pause, fee) are
// signed by the owner's own wallet in the browser. The contract has no withdraw by design.
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { formatUnits, isAddress, parseEther, parseUnits, type Address } from 'viem';
import { useAccount, useReadContracts } from 'wagmi';
import { api, ApiError } from '../lib/api';
import { bscscan } from '../lib/format';
import { ABI, ERC20_ABI, EXECUTOR } from '../wallet/config';
import { useSafeWrite, useTx } from '../wallet/hooks';
import { useHealth } from './Shell';
import { Badge, Button, Card, Field, Input, Notice } from './ui';
import { useUi } from './Ui';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const bnb = (v: number | null | undefined, dp = 6) => (v === null || v === undefined ? '–' : `${v.toFixed(dp)} BNB`);

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line/70 py-2 text-[13px] last:border-b-0">
      <span className="text-muted">{label}</span>
      <span className="text-right font-medium">{children}</span>
    </div>
  );
}

function Addr({ a }: { a: string | null | undefined }) {
  if (!a) return <>–</>;
  return (
    <a className="font-mono text-[12px] hover:underline" href={bscscan.address(a)} target="_blank" rel="noreferrer" title={a}>
      {short(a)}
    </a>
  );
}

/** Two-click confirm: the first click arms it for 8 s, the second sends. */
function ConfirmButton({ label, confirmLabel, onConfirm, busy, disabled }: { label: string; confirmLabel: string; onConfirm: () => void; busy?: boolean; disabled?: boolean }) {
  const [armed, setArmed] = useState(false);
  return (
    <Button
      variant={armed ? 'primary' : 'secondary'}
      busy={busy}
      disabled={disabled}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
          return;
        }
        setArmed(true);
        setTimeout(() => setArmed(false), 8_000);
      }}
    >
      {armed ? confirmLabel : label}
    </Button>
  );
}

function useSweep() {
  const { toast } = useUi();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const send = async (key: string, body: Parameters<typeof api.sweep>[0]) => {
    setBusy(key);
    try {
      const r = await api.sweep(body);
      toast(r.message, r.ok ? 'success' : 'danger');
      await qc.invalidateQueries({ queryKey: ['health'] });
    } catch (e) {
      toast(e instanceof ApiError ? (e.status === 401 ? 'API token missing or wrong: sign in under System settings' : e.message) : (e as Error).message, 'danger');
    } finally {
      setBusy(null);
    }
  };
  return { busy, send };
}

function HotWalletCard() {
  const live = useHealth().data?.engine?.live;
  const { busy, send } = useSweep();
  const [amount, setAmount] = useState('');
  const [amountErr, setAmountErr] = useState('');
  const [token, setToken] = useState('');
  const [tokenAmount, setTokenAmount] = useState('');
  const hot = live?.hot as Address | null | undefined;
  const ready = !!live?.configured && !!live?.ready;
  const openLots = live?.assets?.openLots ?? 0;
  const reserve = live?.reserveBnb ?? 0;
  const tokenOk = isAddress(token);
  const tok = useReadContracts({
    contracts: tokenOk && hot ? [
      { address: token as Address, abi: ERC20_ABI, functionName: 'balanceOf', args: [hot] },
      { address: token as Address, abi: [{ type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] }] as const, functionName: 'decimals' },
      { address: token as Address, abi: [{ type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] }] as const, functionName: 'symbol' },
    ] : [],
    query: { enabled: tokenOk && !!hot, refetchInterval: 15_000 },
  });
  const tBal = tok.data?.[0]?.result as bigint | undefined;
  const tDec = (tok.data?.[1]?.result as number | undefined) ?? 18;
  const tSym = (tok.data?.[2]?.result as string | undefined) ?? 'tokens';

  const sendBnb = (all: boolean) => {
    setAmountErr('');
    if (all) return void send('bnb-all', { asset: 'bnb', amount: 'all' });
    let wei: bigint;
    try {
      wei = parseEther(amount.trim());
    } catch {
      return setAmountErr('Enter an amount in BNB, e.g. 0.001');
    }
    if (wei <= 0n) return setAmountErr('Enter an amount above 0');
    void send('bnb', { asset: 'bnb', amount: wei.toString() });
  };
  const sendToken = (all: boolean) => {
    if (!tokenOk) return;
    if (all) return void send('token-all', { asset: 'token', token, amount: 'all' });
    let units: bigint;
    try {
      units = parseUnits(tokenAmount.trim(), tDec);
    } catch {
      return;
    }
    if (units > 0n) void send('token', { asset: 'token', token, amount: units.toString() });
  };

  return (
    <Card title="Hot wallet" subtitle="The bot's operator wallet: signs trades and pays their gas. Holds BNB only (mostly users' gas credit). Sweeps always go to the cold wallet; the signer refuses any other address.">
      <Row label="Address"><Addr a={hot} /></Row>
      <Row label="BNB">{bnb(live?.hotBalanceBnb)}</Row>
      <Row label="Kept for exits">{openLots ? `${bnb(reserve, 4)} · ${openLots} open lot${openLots === 1 ? '' : 's'}` : 'nothing (no open lots)'}</Row>
      <Row label="Sweeps go to (cold)"><Addr a={live?.cold} /></Row>
      {!ready && (
        <div className="mt-3">
          <Notice tone="warn">Sweeps need LIVE configured with passing boot checks (signer running): {live?.reason ?? 'engine offline'}.</Notice>
        </div>
      )}
      <div className="mt-4 space-y-3">
        <Field label="Send BNB to the cold wallet" error={amountErr || undefined} hint="Leaves the transfer's gas, plus the exit reserve while lots are open. Disarm LIVE first to avoid a clash with a trade.">
          <div className="flex flex-wrap gap-2">
            <Input className="min-w-0 flex-1" inputMode="decimal" placeholder="0.001" value={amount} onChange={(e) => { setAmount(e.target.value); setAmountErr(''); }} aria-label="BNB amount" />
            <ConfirmButton label="Send" confirmLabel="Confirm send" busy={busy === 'bnb'} disabled={!ready || !amount.trim()} onConfirm={() => sendBnb(false)} />
            <ConfirmButton label="Send all" confirmLabel="Confirm send all" busy={busy === 'bnb-all'} disabled={!ready} onConfirm={() => sendBnb(true)} />
          </div>
        </Field>
        <Field label="Send a token to the cold wallet" hint="For a BEP-20 that ended up on the hot wallet. Positions are not here: they live in the contract.">
          <div className="space-y-2">
            <Input placeholder="Token address 0x…" value={token} onChange={(e) => setToken(e.target.value.trim())} aria-label="Token address" />
            {tokenOk && (
              <p className="text-[12px] text-muted">
                Hot wallet holds {tBal === undefined ? '…' : `${formatUnits(tBal, tDec)} ${tSym}`}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Input className="min-w-0 flex-1" inputMode="decimal" placeholder="Amount" value={tokenAmount} onChange={(e) => setTokenAmount(e.target.value)} aria-label="Token amount" />
              <ConfirmButton label="Send" confirmLabel="Confirm send" busy={busy === 'token'} disabled={!ready || !tokenOk || !tokenAmount.trim()} onConfirm={() => sendToken(false)} />
              <ConfirmButton label="Send all" confirmLabel="Confirm send all" busy={busy === 'token-all'} disabled={!ready || !tokenOk || !tBal} onConfirm={() => sendToken(true)} />
            </div>
          </div>
        </Field>
      </div>
    </Card>
  );
}

function ContractCard() {
  const live = useHealth().data?.engine?.live;
  const a = live?.assets;
  const { address } = useAccount();
  const { toast } = useUi();
  const tx = useTx((m, tone) => toast(m, tone));
  const write = useSafeWrite();
  const [fee, setFee] = useState('');
  const [feeErr, setFeeErr] = useState('');
  const isOwner = !!address && !!a?.owner && a.owner.toLowerCase() === address.toLowerCase();

  const setPaused = (p: boolean) =>
    void tx.run(p ? 'pause' : 'resume', p ? 'Pause buys' : 'Resume buys', () => write({ address: EXECUTOR, abi: ABI, functionName: 'setPaused', args: [p] }));
  const saveFee = () => {
    setFeeErr('');
    let wei: bigint;
    try {
      wei = parseEther(fee.trim());
    } catch {
      return setFeeErr('Enter a fee in BNB, e.g. 0.00005');
    }
    if (wei <= 0n) return setFeeErr('Enter a fee above 0');
    if (a && Number(fee) > a.maxFeePerTradeBnb) return setFeeErr(`At most ${a.maxFeePerTradeBnb} BNB (fixed at deploy)`);
    void tx.run('fee', 'Set fee per trade', () => write({ address: EXECUTOR, abi: ABI, functionName: 'setFeePerTrade', args: [wei] }));
  };

  return (
    <Card title="EarlyBird contract" subtitle="Non-custodial: no role can withdraw from it, the owner included. It holds only users' open positions, which come out by selling (bot exits, or a user's own Exit) and pay USDT straight to each user.">
      <Row label="Address"><Addr a={EXECUTOR ?? live?.executor} /></Row>
      {a ? (
        <>
          <Row label="BNB">{bnb(a.bnb)}</Row>
          <Row label="USDT">{a.usdt.toFixed(4)} USDT</Row>
          <Row label="Owed to users (claim)">{a.claimableUsdt.toFixed(4)} USDT</Row>
          <Row label="Lots">{`${a.openLots} open · ${a.lotCount} ever`}</Row>
          <Row label="Fee per trade">{`${a.feePerTradeBnb} BNB (cap ${a.maxFeePerTradeBnb})`}</Row>
          <Row label="New buys">{a.paused ? <Badge tone="danger" dot>Paused</Badge> : <Badge tone="ok" dot>Allowed</Badge>}</Row>
          <Row label="Owner"><Addr a={a.owner} /></Row>
        </>
      ) : (
        <p className="mt-2 text-[12.5px] text-muted">Waiting for the engine's first read of the contract (needs LIVE configured).</p>
      )}
      <div className="mt-4 space-y-3">
        {!isOwner ? (
          <Notice tone="info">Pause and fee changes are signed by the owner wallet{a ? ` (${short(a.owner)})` : ''}. Connect it to use them.</Notice>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {a?.paused ? (
                <ConfirmButton label="Resume new buys" confirmLabel="Confirm resume" busy={tx.busy === 'resume'} onConfirm={() => setPaused(false)} />
              ) : (
                <ConfirmButton label="Pause new buys" confirmLabel="Confirm pause" busy={tx.busy === 'pause'} onConfirm={() => setPaused(true)} />
              )}
              <span className="text-[12px] text-muted">Pause stops buys on-chain at once. Exits, user Exit and Claim keep working.</span>
            </div>
            <Field label="Fee per trade (BNB)" error={feeErr || undefined} hint="Charged from each user's gas credit per trade. Changing it applies at once.">
              <div className="flex gap-2">
                <Input className="min-w-0 flex-1" inputMode="decimal" placeholder={a ? String(a.feePerTradeBnb) : '0.00005'} value={fee} onChange={(e) => { setFee(e.target.value); setFeeErr(''); }} aria-label="Fee per trade" />
                <ConfirmButton label="Save fee" confirmLabel="Confirm fee" busy={tx.busy === 'fee'} disabled={!fee.trim()} onConfirm={saveFee} />
              </div>
            </Field>
          </>
        )}
      </div>
    </Card>
  );
}

function ColdWalletCard() {
  const live = useHealth().data?.engine?.live;
  return (
    <Card title="Cold wallet" subtitle="Receives sweeps from the hot wallet. Its key stays in your own wallet (MetaMask); move these funds from there.">
      <Row label="Address"><Addr a={live?.cold} /></Row>
      <Row label="BNB">{bnb(live?.coldBalanceBnb)}</Row>
    </Card>
  );
}

export function AssetsSection() {
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <HotWalletCard />
      <ContractCard />
      <ColdWalletCard />
    </div>
  );
}

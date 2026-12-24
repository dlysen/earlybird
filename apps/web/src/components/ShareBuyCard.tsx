// A member asks the bot to buy this token for them: their risk share (set on-chain in My account), paid
// from their approved USDT, the fee from their prepaid gas credit. The bot buys through buyFor and then
// manages the position like any bot buy (take-profit, stops, emergency exits); the member can still exit
// or claim from My account. The request is an EIP-712 message signed in the wallet: free, no transaction.
import { MEMBER_BUY_TTL_SEC, MEMBER_BUY_TYPES, memberBuyDomain } from '@lh/chain';
import { useState } from 'react';
import { Link } from 'react-router';
import { getAddress, isAddress } from 'viem';
import { useSignTypedData } from 'wagmi';
import { api, type ScoutToken } from '../lib/api';
import { CHAIN_ID, EXECUTOR } from '../wallet/config';
import { useUserState } from '../wallet/hooks';
import { fmt, skipText } from '../wallet/math';
import { Button, Card } from './ui';
import { useUi } from './Ui';

export function ShareBuyCard({ t }: { t: ScoutToken }) {
  const s = useUserState();
  const { toast } = useUi();
  const sign = useSignTypedData();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!EXECUTOR) return null;

  const blocked = !isAddress(t.token) ? 'Not a token address' : t.rugged ? 'Rugged: no buys' : t.status !== 'passing' && t.status !== 'watching' ? `The bot buys for members only on Passing and Watching tokens (this one is ${t.status}).` : null;
  const why = !s.address
    ? 'Connect your wallet (top right) first.'
    : !s.joined
      ? 'Set up your account first (risk, approval, gas credit).'
      : s.paused
        ? 'Trading is paused by the owner.'
        : s.skip !== undefined && s.skip !== 0
          ? `Not eligible now: ${skipText(s.skip)}.`
          : null;

  const go = async () => {
    if (!armed) return setArmed(true);
    setArmed(false);
    setMsg(null);
    setBusy(true);
    try {
      const user = getAddress(s.address!);
      const token = getAddress(t.token);
      const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
      const deadline = Math.floor(Date.now() / 1000) + MEMBER_BUY_TTL_SEC;
      const signature = await sign.signTypedDataAsync({
        domain: memberBuyDomain(CHAIN_ID, EXECUTOR!),
        types: MEMBER_BUY_TYPES,
        primaryType: 'MemberBuy',
        message: { user, token, nonce, deadline: BigInt(deadline) },
      });
      const r = await api.memberBuy({ user, token, nonce: nonce.toString(), deadline, signature });
      setMsg({ ok: r.ok, text: r.message });
      toast(r.ok ? 'Bought: the bot manages it now' : `Not bought: ${r.message}`, r.ok ? 'success' : 'danger');
    } catch (e) {
      const m = (e as Error).message.split('\n')[0] ?? 'failed';
      setMsg({ ok: false, text: /reject|denied/i.test(m) ? 'Signature cancelled.' : m });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Bot buys my share" subtitle="The bot buys this token for you with your risk share, then manages it: take-profit, trailing stop, stop-loss and emergency exits.">
      <div className="space-y-2.5">
      {s.address && s.joined && (
        <p className="text-[12.5px]">
          Next buy: <b>{s.nextSize ? `${fmt(s.nextSize, 18, 4)} USDT` : '–'}</b> from your wallet · fee from your gas credit
          {s.tradesLeft !== undefined && <> · {String(s.tradesLeft)} trades left today</>}
        </p>
      )}
      <p className="rounded-xl bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">
        Still your risk: new tokens can lose all their value, and an exit can fail if the token blocks sells. You sign a free message (no transaction); the bot pays the gas.
      </p>
      {blocked || why ? (
        <p className="text-[12.5px] text-muted">
          {blocked ?? why} {!blocked && s.address && <Link to="/account" className="font-medium underline">My account</Link>}
        </p>
      ) : (
        <Button onClick={() => void go()} disabled={busy}>
          {busy ? 'Buying…' : armed ? 'Confirm: buy my share, my risk' : 'Buy my share'}
        </Button>
      )}
      {msg && <p className={`text-[12.5px] ${msg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>{msg.text}</p>}
      </div>
    </Card>
  );
}

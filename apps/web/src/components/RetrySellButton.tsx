// "Retry sell" for a TRAPPED real-book position: the engine re-checks the pool, the executor's balance
// (LIVE: can our holder still transfer it?) and a sell sim, then sells everything if it works again.
// Some launches freeze transfers for minutes and then pump; the engine also retries on its own.
import { useRole } from '../wallet/role';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import type { MouseEvent } from 'react';
import { api, controlToken, type Position } from '../lib/api';
import { useControl } from './Shell';
import { useUi } from './Ui';

/** Admin only (bot positions; needs the API token). */
export function RetrySellButton(props: { p: Position; className?: string }) {
  return useRole().isAdmin ? <RetrySellButtonInner {...props} /> : null;
}

function RetrySellButtonInner({ p, className = 'btn btn-ghost btn-xs mt-1.5' }: { p: Position; className?: string }) {
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const m = useMutation({
    mutationFn: () => api.recover(p.id),
    onSuccess: (r) => toast(r.ok ? `Retry: ${r.message}` : `Not sold: ${r.message}`, r.ok ? 'success' : 'danger'),
    onError: (e: Error) => toast(`Not sold: ${e.message}`, 'danger'),
    onSettled: () => setTimeout(() => void qc.invalidateQueries({ queryKey: ['positions'] }), 3_000),
  });
  if (p.status !== 'trapped' || p.profile?.startsWith('shadow-')) return null;
  const why = !c.data?.controlEnabled ? 'Control is off on the API' : !controlToken.get() ? 'Save the API token in Settings first' : undefined;
  const retry = (e: MouseEvent) => {
    e.preventDefault(); // the mobile row is a link
    e.stopPropagation();
    const name = p.symbol ?? p.token.slice(0, 10);
    if (window.confirm(`Retry selling ${name}? The engine checks it sells again first.${p.mode === 'LIVE' ? '\n\nLIVE: if the checks pass, this sends a real sell transaction.' : ''}`)) m.mutate();
  };
  return (
    <button type="button" title={why ?? 'Check whether the token sells again and sell what is left'} className={className} disabled={!!why || m.isPending} onClick={retry}>
      <RotateCcw className="size-3.5" aria-hidden /> {m.isPending ? 'Checking…' : 'Retry sell'}
    </button>
  );
}

// A token's "face": website / X / Telegram / DexScreener icons. Reusable on any page that shows a token.
//
//   <TokenLinks token={p.token} links={p.links} />       links from the API (Scout data), DS always shown
//   <TokenLinks token={l.token} />                       just the DexScreener chart
//   <TokenLinks token={t} links={x} inLink />            inside another <Link> (mobile list rows)
//
// Links come from DexScreener data: untrusted, so only https links are shown, opened without a referrer.
import { Globe, MessageCircle, Twitter } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';

export type TokenLinkSet = {
  websites?: string[];
  x?: string[];
  telegram?: string[];
  dexscreener?: string | null;
};

const safe = (u: unknown): u is string => typeof u === 'string' && /^https:\/\//i.test(u);
const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** DexScreener chart for a BSC token (the token page lists its pairs). */
export const dexscreenerUrl = (token: string) => `https://dexscreener.com/bsc/${token.toLowerCase()}`;

type Item = { u: string; icon: ReactNode; label: string };

export function tokenLinkItems(links: TokenLinkSet | null | undefined, token?: string): Item[] {
  const first = (v: string[] | undefined) => (v ?? []).filter(safe).slice(0, 1);
  const ds = safe(links?.dexscreener) ? links.dexscreener : token && ADDR.test(token) ? dexscreenerUrl(token) : null;
  return [
    ...first(links?.websites).map((u) => ({ u, icon: <Globe className="size-4" />, label: 'Website' })),
    ...first(links?.x).map((u) => ({ u, icon: <Twitter className="size-4" />, label: 'X' })),
    ...first(links?.telegram).map((u) => ({ u, icon: <MessageCircle className="size-4" />, label: 'Telegram' })),
    ...(ds ? [{ u: ds, icon: <span className="text-[10.5px] font-bold">DS</span>, label: 'DexScreener' }] : []),
  ];
}

/**
 * `token`: the address, so a DexScreener link is shown even without `links`.
 * `inLink`: rendered inside another link, so buttons that open a tab instead of nested anchors.
 */
export function TokenLinks({ links, token, inLink = false, className = '' }: { links?: TokenLinkSet | null; token?: string; inLink?: boolean; className?: string }) {
  const items = tokenLinkItems(links, token);
  if (!items.length) return null;
  const open = (e: MouseEvent, u: string) => {
    e.preventDefault();
    e.stopPropagation();
    window.open(u, '_blank', 'noopener,noreferrer');
  };
  return (
    <span className={`inline-flex items-center gap-1.5 ${className}`}>
      {items.map((i) =>
        inLink ? (
          <button key={i.label} type="button" title={`${i.label}: ${i.u}`} aria-label={i.label} className="text-muted hover:text-brand" onClick={(e) => open(e, i.u)}>
            {i.icon}
          </button>
        ) : (
          <a
            key={i.label}
            href={i.u}
            target="_blank"
            rel="noopener noreferrer nofollow"
            title={`${i.label}: ${i.u}`}
            aria-label={i.label}
            className="text-muted hover:text-brand"
            onClick={(e) => e.stopPropagation()}
          >
            {i.icon}
          </a>
        ),
      )}
    </span>
  );
}

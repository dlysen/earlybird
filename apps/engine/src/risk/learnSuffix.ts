// Learns address-suffix red flags from OUR OWN results, not from how often launches rug. Most BSC launches
// rug (88 % of a week's launches here), and a launchpad's vanity suffix (four.meme …4444, Flap …7777) can rug
// 94 % of the time and still be the most profitable group on paper (Flap 2026-12-17: 82 % wins, 7× the rest).
// So a suffix is flagged only when the bot loses on it: enough distinct tokens, net loss, and a high share
// of trapped tokens. Paper and shadow lanes count: they are the measurement.
export type SuffixStat = { suffix: string; tokens: number; positions: number; pnlWei: bigint; trappedTokens: number };

export type SuffixRule = { minTokens: number; minTrappedPct: number };

export type SuffixPick = { suffix: string; reason: string };

/** Suffixes to flag now. `known` = every suffix that already has a flag row (on or off), so a flag the admin switched off is never re-added. */
export function pickSuffixes(stats: SuffixStat[], known: Set<string>, rule: SuffixRule, days: number): SuffixPick[] {
  const out: SuffixPick[] = [];
  for (const s of stats) {
    const suffix = s.suffix.toLowerCase();
    if (!/^[0-9a-f]{4}$/.test(suffix) || known.has(suffix)) continue;
    if (s.tokens < rule.minTokens || s.pnlWei >= 0n) continue;
    const trappedPct = (100 * s.trappedTokens) / s.tokens;
    if (trappedPct < rule.minTrappedPct) continue;
    const bnb = Number(s.pnlWei) / 1e18;
    out.push({ suffix, reason: `auto: …${suffix} lost ${bnb.toFixed(4)} BNB over ${s.tokens} tokens in ${days} d, ${Math.round(trappedPct)} % trapped` });
  }
  return out;
}

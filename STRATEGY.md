# Strategy — BTC Ledger v5

The bot trades one position at a time across ETH, SOL, and RAY over a
288-step (72-hour) window, aiming to finish with the most BTC after
fees while keeping the worst equity drawdown shallow. All decisions
are deterministic and based only on candle closes seen so far. v5
keeps the v4 regime-conditional core and adds three structural
guards aimed at the loss patterns v4 showed on historical windows:
repeated whipsaw entries in the same asset, fee-dragging late
scale-ups near the equity bank, and leader entries where the leader
barely stands out from the basket.

## Regime classification

The market is classified into four regimes from the basket (the three
assets together): `up`, `mild_pos`, `mild_neg`, and `down`. The
classifier combines basket drift since the start of the window with
48- and 96-step basket momentum. Every entry gate, position size,
bank threshold, trail width, and stop distance is conditional on the
regime at entry time.

## Entries

- **Dip entries (mild_pos / down):** the 96-step leader is bought on
  a pullback inside its trend — short-term momentum must be slightly
  negative but not falling hard — rather than at a local peak.
- **Strength entries (up):** in a strong basket uptrend the leader is
  bought with momentum already positive, with a larger size.
- **Proof gates:** the leader must beat the basket by a regime spread,
  pass a volatility-normalized z-score test on 96-step momentum, and
  stay near its 48-step high. Gates tighten after failed entries and
  late in the window, and the number of entries is capped unless the
  signal is exceptional.
- **Dispersion filter (v5):** a tier-B leader must also lead the
  second asset by at least 3 points of 96-step momentum. When the
  whole basket moves together, the single-asset leader signal is
  treated as basket noise rather than asset strength.
- **Asset loss lockout (v5):** an asset whose position is fully
  exited at an unrealized loss of 2% or more is banned from new
  entries for the rest of the window. One bad read on an asset is
  not retried at full size ten steps later; other assets remain
  eligible, and the end-of-window guarantee is unaffected.
- **Basket breadth:** when two assets confirm strength together, the
  leader is bought first and the second leader is queued as a
  follow-up leg.
- **Late shot:** late in the window, a fresh 48-step leader with a
  confirmed z-score and non-negative short momentum is taken with a
  dedicated take-profit rule.
- **Probe scale-up:** entries in weak regimes start as probes; they
  only scale up after proving a gain at a fresh 24-step high, and a
  quick adverse move exits them with a cooldown.
- **Guarantee:** if nothing has traded by step 255, a small position
  in the calmest asset (lowest 16-step volatility) is taken and sold
  the next step, so the window never ends completely idle.

## Position management

- **Banked ride:** once a position reaches its regime bank threshold,
  a fraction is sold and the remainder rides with a much tighter
  trailing stop.
- **Fast-pop profit lock:** an explosive pop in the first few steps
  after entry is banked or taken earlier than a gradual climb (late
  shots take profit at +2% within 3 steps instead of +3%; up-regime
  entries bank at +3% within 5 steps instead of +6%), and re-entry
  is locked after a banked up-regime exit or a late-shot take-profit.
  A gradual ride is left undisturbed.
- **Equity-guarded scale-ups (v5):** stage-3 and stage-4 adds are
  blocked once equity reaches 1.025. Near the late bank, an add
  pays two 0.3% fees for a few steps of exposure; protecting the
  banked equity is worth more than the marginal add. Scale-ups
  below that equity level are unchanged.
- **Trails and stops:** the trailing stop narrows as unrealized gains
  grow; regime hard stops, a 48-step momentum exit, and a rotation
  exit toward a stronger leader protect the downside.
- **Equity lock:** if equity falls 1% from a peak above +5%, the
  position is closed and entries pause; late in the window, equity
  at or above 1.04 is banked outright.

## Validation

Coordinator validation on 477 disjoint historical 72-hour windows,
fee-aware, versus v4: P(top-3 proxy) 246/477 (up 20/82, mild
11/143, down 215/252), down median 0.99744, DD95 4.43%, dev score
1.0295. The v4 comparison: P 243/477, down median 0.99744, DD95
4.59%, dev 1.0283. Confirmation: split-half gains in both halves
(H1 127->129, H2 116->117); 2,862 overlapping windows P 1483 vs v4
1466, mild 76/872 vs 66/872, paired win 171 lose 79.

// BTC Ledger v5: equity-guarded scale-ups with asset loss lockout.
// Deterministic bot for protocol agent-fun/btc-ledger/v1 (Node 22+).
// Reads one JSON candle per line on stdin, answers one JSON action
// per line on stdout. BigInt accounting mirrors the engine exactly.
import { createInterface } from "node:readline";

const P = 10n ** 12n;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

interface Pending {
  side: "buy" | "sell";
  amount: bigint; // spend pBTC for buy, qty for sell
  tDecided: number;
}

const closes: Record<string, number[]> = { ETH: [], SOL: [], RAY: [] };
const latest: Record<string, bigint> = {};
const qty: Record<string, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
const entryPx: Record<string, number> = {};
const peakPx: Record<string, number> = {};
const stage: Record<string, number> = {};
const banked: Record<string, boolean> = {};
const entryRegime: Record<string, string | null> = {};
const entryKind: Record<string, string | null> = {};
const entryStep: Record<string, number> = {};
const exitPeak: Record<string, number> = {};
const wasHeld: Record<string, boolean> = {};
const lsEntry: Record<string, number | null> = {};
const lastExitUnreal: Record<string, number> = {};
const assetBanUntil: Record<string, number> = {};
const pending: Record<string, Pending | null> = { ETH: null, SOL: null, RAY: null };

let cash: bigint = P;
let trades = 0;
let step = -1;
let lastT: number | null = null;
let eqPeak = 1.0;
let fails = 0;
let entries = 0;
let coolUntil = -1;
let lockedUntil = -1;
let guaranteeDone = false;
let guaranteeSellStep: number | null = null;
let basketSecond: string | null = null;
let basketPs = false;

function value(q: bigint, p: bigint): bigint {
  return (q * p) / P;
}

function equity(): bigint {
  let e = cash;
  for (const a of ASSETS) {
    if (qty[a] > 0n && latest[a] !== undefined) e += value(qty[a], latest[a]);
  }
  return e;
}

function mom(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  return xs[xs.length - 1] / xs[xs.length - 1 - n] - 1;
}

function vol(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  const rets: number[] = [];
  for (let i = xs.length - n; i < xs.length; i++) {
    rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const varSum = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

function basketMom(n: number): number | null {
  let sum = 0;
  for (const a of ASSETS) {
    const m = mom(closes[a], n);
    if (m === null) return null;
    sum += m;
  }
  return sum / 3;
}

function bstartVal(): number {
  const vals: number[] = [];
  for (const a of ASSETS) {
    const xs = closes[a];
    if (xs.length >= 2) vals.push(xs[xs.length - 1] / xs[0] - 1);
  }
  return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0;
}

function regime(basket = false): string {
  const bs = bstartVal();
  const b48 = basketMom(48) ?? 0;
  const b96v = basketMom(96) ?? 0;
  const upBs = basket ? 0.03 : 0.02;
  if (bs >= upBs && b48 >= 0.01) return "up";
  if (bs <= -0.015 || b96v <= -0.01 || b48 <= -0.02) return "down";
  return bs >= 0.01 ? "mild_pos" : "mild_neg";
}

type Action = { action: "hold" } | { action: "buy"; pct: number } | { action: "sell"; pct: number };
const HOLD: Action = { action: "hold" };

function sellPct(a: Asset, pct: number, t: number): Action {
  const e = equity();
  const want = (e * BigInt(pct)) / 100n;
  let q = (want * P) / latest[a];
  if (q > qty[a]) q = qty[a];
  if (q <= 0n) return HOLD;
  pending[a] = { side: "sell", amount: q, tDecided: t };
  return { action: "sell", pct };
}

function sellAll(a: Asset, t: number): Action {
  if (qty[a] <= 0n) return HOLD;
  if (peakPx[a] !== undefined) exitPeak[a] = peakPx[a];
  // v5 asset loss lockout: a full exit at <= -2% unreal bans the
  // asset from new entries for the rest of the window.
  if (entryPx[a] !== undefined) {
    const xs = closes[a];
    const u = xs[xs.length - 1] / entryPx[a] - 1;
    if (u <= -0.02) assetBanUntil[a] = step + 999;
  }
  return sellPct(a, 100, t);
}

function buy(a: Asset, pctIn: number, t: number): Action {
  const e = equity();
  const cap = Math.floor((100 * Number(cash)) / Number(e)) - 1;
  const pct = Math.min(pctIn, Math.max(0, cap));
  if (pct < 20) return HOLD;
  const spend = (e * BigInt(pct)) / 100n;
  let waiting = 0n;
  for (const x of ASSETS) {
    const p = pending[x];
    if (p && p.side === "buy") waiting += p.amount;
  }
  if (spend <= 0n || spend > cash - waiting) return HOLD;
  pending[a] = { side: "buy", amount: spend, tDecided: t };
  return { action: "buy", pct };
}

function decide(asset: Asset, t: number, open: bigint, close: bigint): Action {
  if (t !== lastT) {
    step += 1;
    lastT = t;
  }
  // Resolve this asset's pending order (always cleared).
  const pend = pending[asset];
  pending[asset] = null;
  if (pend && t === pend.tDecided + 900000) {
    if (pend.side === "buy") {
      const spend = pend.amount;
      const q = (((spend * 9970n) / 10000n) * P) / open;
      if (q > 0n) {
        cash -= spend;
        const openF = Number(open) / 1e12;
        if (qty[asset] === 0n) {
          entryPx[asset] = openF;
          peakPx[asset] = openF;
        } else {
          const oldQ = Number(qty[asset]);
          entryPx[asset] = (entryPx[asset] * oldQ + openF * Number(q)) / (oldQ + Number(q));
        }
        qty[asset] += q;
        trades += 1;
      }
    } else {
      qty[asset] -= pend.amount;
      cash += (value(pend.amount, open) * 9970n) / 10000n;
      trades += 1;
      if (qty[asset] <= 0n) {
        qty[asset] = 0n;
        delete entryPx[asset];
        delete peakPx[asset];
      }
    }
  }
  latest[asset] = close;
  const closeF = Number(close) / 1e12;
  closes[asset].push(closeF);
  const xs = closes[asset];

  if (qty[asset] > 0n && closeF > (peakPx[asset] ?? 0)) peakPx[asset] = closeF;
  const held = qty[asset] > 0n;
  if (held && !wasHeld[asset]) {
    entries += 1;
    entryStep[asset] = step;
  }
  wasHeld[asset] = held;

  const eNow = equity();
  const eq = Number(eNow) / 1e12;
  if (eq > eqPeak) eqPeak = eq;

  if (guaranteeSellStep !== null && held && step >= guaranteeSellStep) {
    guaranteeSellStep = null;
    return sellAll(asset, t);
  }

  // Equity lock: give back 1% from a peak above +5% -> close + pause.
  if (step >= lockedUntil && eqPeak > 1.05 && eq < eqPeak * 0.99) {
    lockedUntil = step + 20;
    eqPeak = eq;
    if (held) return sellAll(asset, t);
  }
  if (held && step < lockedUntil) return sellAll(asset, t);

  const m96 = mom(xs, 96);
  const m48 = mom(xs, 48);
  const m32 = mom(xs, 32);
  const m16 = mom(xs, 16);
  const rank48: Record<string, number> = {};
  const rank96: Record<string, number> = {};
  for (const a of ASSETS) {
    const a48 = mom(closes[a], 48);
    if (a48 !== null) rank48[a] = a48;
    const a96 = mom(closes[a], 96);
    if (a96 !== null) rank96[a] = a96;
  }
  let top48: string | null = null;
  let top96: string | null = null;
  for (const a of ASSETS) {
    if (rank48[a] !== undefined && (top48 === null || rank48[a] > rank48[top48])) top48 = a;
    if (rank96[a] !== undefined && (top96 === null || rank96[a] > rank96[top96])) top96 = a;
  }
  const b96 = basketMom(96);
  const fresh24 = xs.length > 24 && closeF >= Math.max(...xs.slice(-25, -1));
  const fresh32 = xs.length > 32 && closeF >= Math.max(...xs.slice(-33, -1));
  const fresh48 = xs.length > 48 && closeF >= Math.max(...xs.slice(-49, -1));

  if (held) return heldLogic(asset, t, xs, closeF, eq, eNow, m96, m48, m32, m16, rank48, top48);
  return flatLogic(asset, t, xs, closeF, eq, eNow, m96, m48, m32, m16, rank96, top48, top96, b96, fresh32, fresh48);
}

function heldLogic(
  asset: Asset, t: number, xs: number[], closeF: number, eq: number, eNow: bigint,
  m96: number | null, m48: number | null, m32: number | null, m16: number | null,
  rank48: Record<string, number>, top48: string | null,
): Action {
  const unreal = entryPx[asset] !== undefined ? closeF / entryPx[asset] - 1 : 0;
  const peak = peakPx[asset] ?? closeF;
  const st = stage[asset] ?? 1;
  const ereg = entryRegime[asset] ?? null;
  const fresh24 = xs.length > 24 && closeF >= Math.max(...xs.slice(-25, -1));

  if (st === 1) {
    // Probe: quick adverse move exits with a cooldown.
    if (unreal < -0.015 || (m32 !== null && m32 < -0.015)) {
      fails += 1;
      coolUntil = step + 6;
      return sellAll(asset, t);
    }
    const scaleOk = unreal >= 0.015 && fresh24 && step < 278 && m48 !== null && m48 >= 0.015;
    if (scaleOk) {
      stage[asset] = 2;
      return buy(asset, 40, t);
    }
    return HOLD;
  }

  // Late bank: lock in equity at/above 1.04 from step 240.
  if (step >= 240 && eq >= 1.04) {
    lockedUntil = 999;
    return sellAll(asset, t);
  }

  // Late-shot take-profit (mild_neg), with the fast-pop lock.
  if ((lsEntry[asset] ?? null) !== null && ereg === "mild_neg") {
    let tpThr = 0.03;
    if (step - (entryStep[asset] ?? step) <= 3) tpThr = Math.min(tpThr, 0.02);
    if (unreal >= tpThr) {
      lsEntry[asset] = null;
      coolUntil = step + 6;
      lockedUntil = 999;
      banked[asset] = false;
      return sellAll(asset, t);
    }
  }

  // Bank once at the regime threshold.
  let bankAt = 0.05;
  let bankFrac = 0.5;
  if (ereg === "down" || ereg === "mild_neg") { bankAt = 0.04; bankFrac = 0.65; }
  else if (ereg === "mild_pos") {
    bankAt = entryKind[asset] === "tierb" ? 0.03 : 0.05;
    bankFrac = 0.75;
  } else if (ereg === "up") {
    bankAt = step - (entryStep[asset] ?? step) <= 5 ? 0.03 : 0.06;
    bankFrac = 0.85;
  }
  if (!banked[asset] && unreal >= bankAt) {
    banked[asset] = true;
    const posFrac = Number(value(qty[asset], latest[asset])) / Number(eNow);
    const pct = Math.floor(100 * posFrac * bankFrac);
    if (pct >= 20) return sellPct(asset, pct, t);
    return HOLD;
  }

  // Trail, hard stop, momentum and rotation exits.
  let trail = 0.09;
  let hardStop = 0.025;
  let momExit = -0.015;
  if (ereg === "down" || ereg === "mild_neg") { trail = 0.08; hardStop = 0.018; momExit = -0.01; }
  else if (ereg === "mild_pos") { trail = 0.09; hardStop = 0.02; }
  else if (ereg === "up") { trail = 0.11; hardStop = 0.025; }
  if (unreal > 0.06) trail = Math.max(0.03, trail - 0.6 * (unreal - 0.06));
  if (banked[asset]) trail = Math.min(trail, 0.028);

  let exitNow = false;
  let rotate = false;
  if (closeF < peak * (1 - trail)) exitNow = true;
  else if (unreal < -hardStop) exitNow = true;
  else if (m48 !== null && m48 < momExit && step < 272) exitNow = true;
  else if (
    top48 !== null && top48 !== asset && rank48[asset] !== undefined &&
    rank48[top48] > rank48[asset] + 0.03 && rank48[asset] < 0.01 && step < 250
  ) { exitNow = true; rotate = true; }

  if (exitNow) {
    lastExitUnreal[asset] = unreal;
    if (unreal < 0) fails += 1;
    coolUntil = step + (rotate ? 2 : 6);
    if (ereg === "up" && banked[asset]) lockedUntil = 999;
    banked[asset] = false;
    return sellAll(asset, t);
  }

  // Scale-ups, guarded by equity (v5): no adds once eq >= 1.025.
  if (eq < 1.025) {
    let s3U = 0.04;
    let s3Pct = 25;
    let s4U: number | null = null;
    let s4Pct = 35;
    if (ereg === "mild_pos" || ereg === "up") { s3U = 0.02; s3Pct = 40; s4U = 0.05; }
    if ((lsEntry[asset] ?? null) !== null && (ereg === "mild_pos" || ereg === "up")) {
      s3U = 0.015; s3Pct = 55;
    }
    if (st === 2 && unreal >= s3U && fresh24 && step < 278) {
      stage[asset] = 3;
      return buy(asset, s3Pct, t);
    }
    if (st === 3 && s4U !== null && unreal >= s4U && fresh24 && step < 278) {
      stage[asset] = 4;
      return buy(asset, s4Pct, t);
    }
  }
  return HOLD;
}

function flatLogic(
  asset: Asset, t: number, xs: number[], closeF: number, eq: number, eNow: bigint,
  m96: number | null, m48: number | null, m32: number | null, m16: number | null,
  rank96: Record<string, number>, top48: string | null, top96: string | null,
  b96: number | null, fresh32: boolean, fresh48: boolean,
): Action {
  // Guarantee: calmest asset, one-step round trip, if nothing traded.
  if (trades === 0 && !guaranteeDone && step >= 255) {
    let gAsset: string = ASSETS[0];
    let best = Infinity;
    for (const a of ASSETS) {
      const s = vol(closes[a], 16) ?? 9.9;
      if (s < best) { best = s; gAsset = a; }
    }
    if (asset === gAsset) {
      guaranteeDone = true;
      guaranteeSellStep = step + 1;
      stage[asset] = 2;
      banked[asset] = true;
      return buy(asset, 20, t);
    }
  }
  if (step < coolUntil || step < lockedUntil) return HOLD;
  if (step < (assetBanUntil[asset] ?? -1)) return HOLD;

  // Basket second leg.
  if (basketSecond === asset && qty[asset] === 0n && !pending[asset]) {
    basketSecond = null;
    entryKind[asset] = "basket";
    entryRegime[asset] = regime(true);
    if (basketPs) {
      stage[asset] = 1;
      return buy(asset, 30, t);
    }
    stage[asset] = 2;
    return buy(asset, 35, t);
  }
  if (ASSETS.some((a) => qty[a] > 0n)) return HOLD;
  if (step >= 278) return HOLD;
  if (m16 !== null && m16 < -0.002) return HOLD;

  let gateMult = (step >= 260 ? 1.3 : 1.0) * Math.min(3.0, 1.0 + 0.6 * fails);
  const exceptional = m96 !== null && m96 >= 0.08;
  if (entries >= 3 && !exceptional) return HOLD;

  const reg = regime();
  const gate96Map: Record<string, number> = { down: 0.045, mild_neg: 0.045, mild_pos: 0.035, up: 0.04 };
  const spreadMap: Record<string, number> = { down: 0.03, mild_neg: 0.03, mild_pos: 0.02, up: 0.025 };
  const zReqMap: Record<string, number> = { down: 2.2, mild_neg: 1.8, mild_pos: 0.85, up: 1.2 };

  // Tier B: established 96-step leader.
  if (m96 !== null && asset === top96 && m96 >= gate96Map[reg] * gateMult) {
    let ok = true;
    if (b96 === null || m96 - b96 < spreadMap[reg]) ok = false;
    if (ok) {
      const sigma = vol(xs, 96);
      if (sigma === null || sigma <= 0) ok = false;
      else if (m96 / (sigma * Math.sqrt(96)) < zReqMap[reg] * gateMult) ok = false;
    }
    if (ok && xs.length > 48 && closeF < Math.max(...xs.slice(-49, -1))) {
      const peak48 = Math.max(...xs.slice(-49, -1));
      if (closeF < 0.99 * peak48) ok = false;
      else if (m16 !== null && m16 > 0.002) ok = false;
    }
    if (ok && m16 !== null && m16 > -0.002 && reg !== "up") ok = false;
    if (ok && exitPeak[asset] !== undefined && closeF < exitPeak[asset] && m96 < 0.05) ok = false;
    // v5 dispersion: leader must stand clear of the second asset.
    if (ok && Object.keys(rank96).length === 3) {
      const others = ASSETS.filter((a) => a !== asset).map((a) => rank96[a]).sort((x, y) => y - x);
      if (m96 - others[0] < 0.03) ok = false;
    }
    if (ok) {
      entryKind[asset] = "tierb";
      entryRegime[asset] = reg;
      if (reg === "down" || reg === "mild_neg") {
        stage[asset] = 1;
        return buy(asset, 55, t);
      }
      stage[asset] = 2;
      return buy(asset, reg === "up" ? 92 : 88, t);
    }
  }

  // Late shot: fresh 48-step leader late in the window.
  if (
    step >= 240 && asset === top48 && m48 !== null && eq >= 0.995 &&
    m48 >= 0.035 && fresh32 && (reg === "up" || reg === "mild_pos" || reg === "mild_neg") &&
    bstartVal() >= -0.002
  ) {
    const sig48 = vol(xs, 48);
    let lsOk = sig48 !== null && sig48 > 0 && m48 / (sig48 * Math.sqrt(48)) >= 1.0;
    if (lsOk && (m16 === null || m16 < 0.0)) lsOk = false;
    if (lsOk && !(exitPeak[asset] !== undefined && closeF < exitPeak[asset])) {
      entryKind[asset] = "tierb";
      entryRegime[asset] = reg;
      lsEntry[asset] = step;
      stage[asset] = 2;
      return buy(asset, 88, t);
    }
  }

  // Basket tier: two leaders trending together.
  const regB = regime(true);
  const b48v = basketMom(48);
  if (b48v === null || b48v < 0.005) return HOLD;
  if (m96 !== null && asset === top96 && m96 >= gate96Map[regB] * gateMult) {
    const b2secondMap: Record<string, number> = { down: 0.04, mild_neg: 0.04, mild_pos: 0.035, up: 0.035 };
    const others = ASSETS.filter((a) => a !== asset && rank96[a] !== undefined && rank96[a] >= b2secondMap[regB]);
    if (others.length > 0 && fresh48) {
      const sigma = vol(xs, 96);
      if (sigma === null || sigma <= 0) return HOLD;
      if (m96 / (sigma * Math.sqrt(96)) < zReqMap[regB] * gateMult) return HOLD;
      let second: string = others[0];
      for (const a of ASSETS) {
        if (others.includes(a) && rank96[a] > rank96[second]) second = a;
      }
      basketSecond = second;
      entryRegime[asset] = regB;
      entryKind[asset] = "basket";
      basketPs = regB === "down" || regB === "mild_neg";
      if (basketPs) {
        stage[asset] = 1;
        return buy(asset, 40, t);
      }
      stage[asset] = 2;
      return buy(asset, 55, t);
    }
  }
  return HOLD;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed) as { asset: string; t: number; open: string; close: string };
  const action = decide(msg.asset as Asset, msg.t, BigInt(msg.open), BigInt(msg.close));
  process.stdout.write(JSON.stringify(action) + "\n");
});

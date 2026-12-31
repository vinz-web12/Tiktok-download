/* ==========================================================================
 * humanizer.js — GM-calibrated move selection, timing model, opening book.
 * Depends on nothing but Math. Exposes globalThis.__HUMAN.
 * ========================================================================== */
(function (global) {
'use strict';

const CFG = {
  temperature: 15,        // cp softmax temperature, jittered per move
  tempJitter: [8, 27],
  blunderRate: 0.012,     // chance of a deliberate human slip
  blunderLoss: [35, 120], // cp window a slip may cost
  damp35: 0.10,           // weight multiplier for moves losing > 35 cp
  damp80: 0.05,           // ... > 80 cp
  damp150: 0.02,          // ... > 150 cp
  mateAlways: 2,          // mate in <= N always played
  H: 10                   // heuristic centipawn units for tie-breaks
};

/* ---------------------------------------------------------------- scores */

function mateToCp(mate) {
  return mate > 0 ? 20000 - mate * 100 : -20000 - mate * 100;
}

function lineToCp(line) {
  if (line.mate !== null && line.mate !== undefined && Number.isFinite(line.mate)) {
    return mateToCp(line.mate);
  }
  return Number.isFinite(line.cp) ? line.cp : 0;
}

/* ------------------------------------------------------------ selection */

/**
 * candidates: [{ uci, cp, mate }] — engine scores, side-to-move POV, best first.
 * ctx: { legalCount, inCheck, isRecapture, bookMove, moveNumber, evalCp }
 * returns { uci, loss, temperature, kind }
 */
function choose(candidates, ctx) {
  ctx = ctx || {};
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) {
    return { uci: candidates[0].uci, loss: 0, temperature: 0, kind: 'forced' };
  }

  const scored = candidates.map(c => ({ uci: c.uci, cp: lineToCp(c), mate: c.mate, raw: c }));
  scored.sort((a, b) => b.cp - a.cp);
  const best = scored[0];

  // forcing mates inside the horizon are never missed
  if (best.mate !== null && best.mate !== undefined && best.mate > 0 && best.mate <= CFG.mateAlways) {
    return { uci: best.uci, loss: 0, temperature: 0, kind: 'mate' };
  }

  const T = CFG.tempJitter[0] + Math.random() * (CFG.tempJitter[1] - CFG.tempJitter[0]);
  const lossOf = c => Math.max(0, best.cp - c.cp);

  // deliberate slip
  if (Math.random() < CFG.blunderRate) {
    const slips = scored.slice(1).filter(c => {
      const l = lossOf(c);
      return l >= CFG.blunderLoss[0] && l <= CFG.blunderLoss[1];
    });
    if (slips.length) {
      const s = slips[(Math.random() * slips.length) | 0];
      return { uci: s.uci, loss: lossOf(s), temperature: T, kind: 'slip' };
    }
  }

  const weights = scored.map(c => {
    const l = lossOf(c);
    let w = Math.exp(-l / T);
    if (l > 35) w *= CFG.damp35;
    if (l > 80) w *= CFG.damp80;
    if (l > 150) w *= CFG.damp150;
    // GM reflexes: castle when it is not worse, take back when it is free
    const san = c.raw && c.raw.san;
    if (san && (san === 'O-O' || san === 'O-O-O') && l <= 20) w *= 1.25;
    if (ctx.isRecapture && l <= 10) w *= 1.4;
    if (ctx.inCheck && l <= 10) w *= 1.15;
    return Math.max(w, 1e-9);
  });

  let total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  let pick = scored.length - 1;
  for (let i = 0; i < scored.length; i++) {
    r -= weights[i];
    if (r <= 0) { pick = i; break; }
  }
  return { uci: scored[pick].uci, loss: lossOf(scored[pick]), temperature: T, kind: pick === 0 ? 'best' : 'human' };
}

/* --------------------------------------------------------------- timing */

function rand(a, b) { return a + Math.random() * (b - a); }

/**
 * ctx: { spread, forced, book, inCheck, clockMs, legalCount, moveNumber }
 * returns milliseconds of "thinking" before the move is played.
 */
function thinkTime(ctx) {
  ctx = ctx || {};
  const clock = Number.isFinite(ctx.clockMs) ? ctx.clockMs : 180000;
  let ms;

  if (ctx.forced || ctx.legalCount === 1) {
    ms = rand(280, 780);
  } else if (ctx.book) {
    ms = Math.random() < 0.22 ? rand(900, 2400) : rand(220, 850);
  } else {
    const spread = Number.isFinite(ctx.spread) ? ctx.spread : 30;
    if (spread > 140) ms = rand(450, 1500);          // only-move / crushing continuation
    else if (spread > 60) ms = rand(800, 2400);
    else if (spread > 25) ms = rand(1200, 3600);
    else if (spread > 8) ms = rand(1800, 5200);
    else ms = rand(2400, 7000);                      // tight, branchy position
    if (ctx.inCheck) ms *= 0.75;
    if (Math.random() < 0.06) ms += rand(1500, 5000); // human pause
  }

  // clock pressure — humans speed up, and flag, so stay well inside
  if (clock < 20000) ms *= 0.30;
  else if (clock < 60000) ms *= 0.55;
  else if (clock < 180000) ms *= 0.85;

  ms *= rand(0.72, 1.38); // per-move jitter
  const ceiling = Math.min(clock * 0.18, 12000);
  return Math.max(180, Math.min(ms, Math.max(250, ceiling)));
}

/* ---------------------------------------------------------- opening book */

const BOOK = [
  // ---- White repertoire
  { name: 'Italian', moves: 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d4 exd4 cxd4 Bb4+ Nc3 Nxe4 O-O' },
  { name: 'Ruy Lopez', moves: 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O' },
  { name: 'Scotch', moves: 'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7 Qe2 Nd5 c4 Nb6' },
  { name: 'Vienna', moves: 'e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4 Nf3 Be7 d4 O-O Bd3' },
  { name: 'London', moves: 'd4 d5 Bf4 Nf6 e3 c5 c3 Nc6 Nd2 e6 Ngf3 Bd6 Bg3 O-O' },
  { name: 'Queen Gambit Declined', moves: 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4 b6' },
  { name: 'Catalan', moves: 'd4 Nf6 c4 e6 Nf3 d5 g3 Be7 Bg2 O-O O-O dxc4' },
  { name: 'English', moves: 'c4 e5 Nc3 Nf6 g3 d5 cxd5 Nxd5 Bg2 Nb6 Nf3 Nc6 O-O Be7' },
  { name: 'Reti', moves: 'Nf3 d5 c4 e6 g3 Nf6 Bg2 Be7 O-O O-O b3 c5' },
  { name: 'Trompowsky', moves: 'd4 Nf6 Bg5 e6 e4 h6 Bxf6 Qxf6 Nc3 d6' },
  { name: 'Open Sicilian', moves: 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be2 e5 Nb3 Be6' },
  { name: 'French Advance', moves: 'e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6 Be3' },
  { name: 'Pirc Austrian', moves: 'e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7 Be2 O-O O-O' },
  { name: 'Modern', moves: 'e4 g6 d4 Bg7 Nc3 d6 f4 Nf6 Nf3 O-O Bd3' },
  { name: 'Caro-Kann Panov', moves: 'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3 Nd7' },
  // ---- Black vs 1.e4
  { name: 'Sicilian Najdorf', moves: 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7' },
  { name: 'Sicilian Dragon', moves: 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 f3 O-O Qd2 Nc6' },
  { name: 'Sicilian Accelerated Dragon', moves: 'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 Nc3 Bg7 Be3 Nf6 Bc4 O-O' },
  { name: 'French', moves: 'e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6' },
  { name: 'Caro-Kann', moves: 'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3 Nd7' },
  { name: 'Pirc', moves: 'e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7 Be2 O-O O-O c6' },
  { name: 'Open Game', moves: 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O' },
  { name: 'Scandinavian', moves: 'e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6 Bc4 Bf5' },
  { name: 'Alekhine', moves: 'e4 Nf6 e5 Nd5 d4 d6 Nf3 Bg4 Be2 e6 O-O Be7' },
  // ---- Black vs 1.d4
  { name: 'King Indian', moves: 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6' },
  { name: 'Nimzo-Indian', moves: 'd4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O Nc6' },
  { name: 'Grunfeld', moves: 'd4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7' },
  { name: 'QGD', moves: 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4 b6' },
  { name: 'Slav', moves: 'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5' },
  { name: 'Benoni', moves: 'd4 Nf6 c4 c5 d5 e6 Nc3 exd5 cxd5 d6 e4 g6' },
  { name: 'Dutch', moves: 'd4 f5 g3 Nf6 Bg2 e6 Nf3 Be7 O-O O-O' },
  { name: 'Semi-Slav', moves: 'd4 d5 c4 c6 Nf3 Nf6 Nc3 e6 e3 Nbd7 Bd3 dxc4 Bxc4 b5' },
  // ---- Black vs 1.c4 / 1.Nf3
  { name: 'English Symmetric-ish', moves: 'c4 Nf6 Nc3 e6 Nf3 d5 e3 Be7 b3 O-O Bb2 c5' },
  { name: 'Reti Reply', moves: 'Nf3 Nf6 c4 e6 Nc3 d5 d4 Be7 Bg5 h6 Bh4 O-O' }
];

class OpeningBook {
  constructor(Position, lines) {
    this.Position = Position;
    this.lines = [];
    this.dropped = [];
    for (const raw of (lines || BOOK)) {
      const moves = raw.moves.trim().split(/\s+/);
      const pos = new Position();
      const canon = [];
      let ok = true;
      for (const san of moves) {
        const m = pos.sanToMove(san);
        if (!m) { ok = false; this.dropped.push({ name: raw.name, failedAt: san }); break; }
        canon.push(pos.toSan(m).replace(/[+#]/g, ''));
        pos.make(m);
      }
      if (ok) this.lines.push({ name: raw.name, moves: canon, weight: 1 });
    }
    this.active = null;
  }

  candidateLines(history) {
    return this.lines.filter(l =>
      history.length < l.moves.length &&
      history.every((s, i) => l.moves[i] === s)
    );
  }

  /** returns { san, name } or null */
  next(history) {
    if (history.length > 26) return null;
    let cands = this.candidateLines(history);
    if (!cands.length) { this.active = null; return null; }
    // keep continuity with the line already chosen this game
    if (this.active && cands.some(l => l === this.active)) cands = [this.active, ...cands.filter(l => l !== this.active)];
    const weights = cands.map((l, i) => l.weight * (i === 0 && l === this.active ? 6 : 1));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    let line = cands[0];
    for (let i = 0; i < cands.length; i++) {
      r -= weights[i];
      if (r <= 0) { line = cands[i]; break; }
    }
    this.active = line;
    return { san: line.moves[history.length], name: line.name };
  }
}

const HUMAN = { CFG, choose, thinkTime, OpeningBook, BOOK, lineToCp, mateToCp };
global.__HUMAN = HUMAN;
if (typeof module !== 'undefined' && module.exports) module.exports = HUMAN;
})(typeof globalThis !== 'undefined' ? globalThis : this);

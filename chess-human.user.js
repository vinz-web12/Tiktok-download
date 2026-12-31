// ==UserScript==
// @name         HCE — chess.com human GM engine
// @namespace    olltaterfx.hce
// @version      1.0.0
// @description  Humanized Stockfish for chess.com: GM-calibrated move selection, human timing model, 34-line opening book.
// @author       olltaterfx
// @match        https://www.chess.com/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      cdn.jsdelivr.net
// ==/UserScript==

/* ==========================================================================
 * core.js — compact chess rules core (movegen, SAN, FEN, make/unmake)
 * No dependencies. Exposes globalThis.__HCE.
 * ========================================================================== */
(function (global) {
'use strict';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const FILES = 'abcdefgh';
const NDIR = [[1,2],[2,1],[2,-1],[1,-2],[-1,-2],[-2,-1],[-2,1],[-1,2]];
const BDIR = [[1,1],[1,-1],[-1,1],[-1,-1]];
const RDIR = [[1,0],[-1,0],[0,1],[0,-1]];
const KDIR = BDIR.concat(RDIR);
const PROMOS = ['q','r','b','n'];

const isWhite = p => p >= 'A' && p <= 'Z';
const colorOf = p => (isWhite(p) ? 'w' : 'b');
const sqName = i => FILES[i & 7] + ((i >> 3) + 1);
const nameSq = s => (s.charCodeAt(1) - 49) * 8 + FILES.indexOf(s[0]);

class Position {
  constructor(fen) {
    this.b = new Array(64).fill('');
    this.turn = 'w';
    this.castling = '-';
    this.ep = -1;
    this.half = 0;
    this.full = 1;
    this.load(fen || START_FEN);
  }

  load(fen) {
    const parts = String(fen).trim().split(/\s+/);
    this.b = new Array(64).fill('');
    let r = 7, f = 0;
    for (const ch of parts[0]) {
      if (ch === '/') { r--; f = 0; }
      else if (ch >= '1' && ch <= '8') f += +ch;
      else if (ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z') { this.b[r * 8 + f] = ch; f++; }
    }
    this.turn = parts[1] === 'b' ? 'b' : 'w';
    this.castling = parts[2] && parts[2] !== '-' ? parts[2] : '-';
    this.ep = parts[3] && parts[3] !== '-' ? nameSq(parts[3]) : -1;
    this.half = +(parts[4] || 0);
    this.full = +(parts[5] || 1);
    return this;
  }

  fen() {
    let s = '';
    for (let r = 7; r >= 0; r--) {
      let empty = 0;
      for (let f = 0; f < 8; f++) {
        const p = this.b[r * 8 + f];
        if (!p) { empty++; continue; }
        if (empty) { s += empty; empty = 0; }
        s += p;
      }
      if (empty) s += empty;
      if (r) s += '/';
    }
    return s + ' ' + this.turn + ' ' + (this.castling || '-') + ' ' +
      (this.ep >= 0 ? sqName(this.ep) : '-') + ' ' + this.half + ' ' + this.full;
  }

  clone() { return new Position(this.fen()); }

  kingSquare(color) {
    const k = color === 'w' ? 'K' : 'k';
    for (let i = 0; i < 64; i++) if (this.b[i] === k) return i;
    return -1;
  }

  inCheck(color) {
    const k = this.kingSquare(color || this.turn);
    return k >= 0 && this.isAttacked(k, color === 'w' ? 'b' : 'w');
  }

  isAttacked(sq, by) {
    const f = sq & 7, r = sq >> 3;
    // pawns: a pawn of color `by` sits one rank "behind" sq in its push direction
    const pdr = by === 'w' ? -1 : 1;
    for (const df of [-1, 1]) {
      const ff = f + df, rr = r + pdr;
      if (ff < 0 || ff > 7 || rr < 0 || rr > 7) continue;
      const p = this.b[rr * 8 + ff];
      if (p && colorOf(p) === by && (p === 'P' || p === 'p')) return true;
    }
    for (const [df, dr] of NDIR) {
      const ff = f + df, rr = r + dr;
      if (ff < 0 || ff > 7 || rr < 0 || rr > 7) continue;
      const p = this.b[rr * 8 + ff];
      if (!p || colorOf(p) !== by) continue;
      const up = p.toUpperCase();
      if (up === 'N') return true;
    }
    for (const [df, dr] of KDIR) {
      const ff = f + df, rr = r + dr;
      if (ff < 0 || ff > 7 || rr < 0 || rr > 7) continue;
      const p = this.b[rr * 8 + ff];
      if (p && colorOf(p) === by && p.toUpperCase() === 'K') return true;
    }
    for (const [df, dr] of BDIR) {
      let ff = f + df, rr = r + dr;
      while (ff >= 0 && ff < 8 && rr >= 0 && rr < 8) {
        const p = this.b[rr * 8 + ff];
        if (p) {
          if (colorOf(p) === by) { const up = p.toUpperCase(); if (up === 'B' || up === 'Q') return true; }
          break;
        }
        ff += df; rr += dr;
      }
    }
    for (const [df, dr] of RDIR) {
      let ff = f + df, rr = r + dr;
      while (ff >= 0 && ff < 8 && rr >= 0 && rr < 8) {
        const p = this.b[rr * 8 + ff];
        if (p) {
          if (colorOf(p) === by) { const up = p.toUpperCase(); if (up === 'R' || up === 'Q') return true; }
          break;
        }
        ff += df; rr += dr;
      }
    }
    return false;
  }

  generatePseudo() {
    const out = [];
    const turn = this.turn;
    for (let i = 0; i < 64; i++) {
      const p = this.b[i];
      if (!p || colorOf(p) !== turn) continue;
      const up = p.toUpperCase();
      const f = i & 7, r = i >> 3;

      if (up === 'P') {
        const dir = turn === 'w' ? 1 : -1;
        const startR = turn === 'w' ? 1 : 6;
        const promoR = turn === 'w' ? 7 : 0;
        const one = i + dir * 8;
        if (one >= 0 && one < 64 && !this.b[one]) {
          if ((one >> 3) === promoR) {
            for (const pr of PROMOS) out.push({ from: i, to: one, promo: pr });
          } else {
            out.push({ from: i, to: one, promo: null });
            const two = i + dir * 16;
            if (r === startR && !this.b[two]) out.push({ from: i, to: two, promo: null });
          }
        }
        for (const df of [-1, 1]) {
          const ff = f + df;
          if (ff < 0 || ff > 7) continue;
          const t = (r + dir) * 8 + ff;
          if (t < 0 || t > 63) continue;
          const tp = this.b[t];
          if (tp && colorOf(tp) !== turn) {
            if ((t >> 3) === promoR) {
              for (const pr of PROMOS) out.push({ from: i, to: t, promo: pr });
            } else out.push({ from: i, to: t, promo: null });
          } else if (!tp && t === this.ep) {
            out.push({ from: i, to: t, promo: null, ep: true });
          }
        }
      } else if (up === 'N' || up === 'K') {
        const dirs = up === 'N' ? NDIR : KDIR;
        for (const [df, dr] of dirs) {
          const ff = f + df, rr = r + dr;
          if (ff < 0 || ff > 7 || rr < 0 || rr > 7) continue;
          const t = rr * 8 + ff;
          const tp = this.b[t];
          if (tp && colorOf(tp) === turn) continue;
          out.push({ from: i, to: t, promo: null });
        }
      } else {
        const dirs = up === 'B' ? BDIR : up === 'R' ? RDIR : KDIR;
        for (const [df, dr] of dirs) {
          let ff = f + df, rr = r + dr;
          while (ff >= 0 && ff < 8 && rr >= 0 && rr < 8) {
            const t = rr * 8 + ff;
            const tp = this.b[t];
            if (tp) {
              if (colorOf(tp) !== turn) out.push({ from: i, to: t, promo: null });
              break;
            }
            out.push({ from: i, to: t, promo: null });
            ff += df; rr += dr;
          }
        }
      }
    }

    // castling
    if (turn === 'w') {
      if (this.b[4] === 'K' && !this.isAttacked(4, 'b')) {
        if (this.castling.includes('K') && !this.b[5] && !this.b[6] && this.b[7] === 'R' &&
            !this.isAttacked(5, 'b') && !this.isAttacked(6, 'b'))
          out.push({ from: 4, to: 6, promo: null, castle: 'K' });
        if (this.castling.includes('Q') && !this.b[3] && !this.b[2] && !this.b[1] && this.b[0] === 'R' &&
            !this.isAttacked(3, 'b') && !this.isAttacked(2, 'b'))
          out.push({ from: 4, to: 2, promo: null, castle: 'Q' });
      }
    } else {
      if (this.b[60] === 'k' && !this.isAttacked(60, 'w')) {
        if (this.castling.includes('k') && !this.b[61] && !this.b[62] && this.b[63] === 'r' &&
            !this.isAttacked(61, 'w') && !this.isAttacked(62, 'w'))
          out.push({ from: 60, to: 62, promo: null, castle: 'K' });
        if (this.castling.includes('q') && !this.b[59] && !this.b[58] && !this.b[57] && this.b[56] === 'r' &&
            !this.isAttacked(59, 'w') && !this.isAttacked(58, 'w'))
          out.push({ from: 60, to: 58, promo: null, castle: 'Q' });
      }
    }
    return out;
  }

  make(m) {
    const p = this.b[m.from];
    const st = {
      from: m.from, to: m.to, piece: p, captured: this.b[m.to], promo: m.promo || null,
      epCap: false, epCapSq: -1, epCapPiece: '', rookFrom: -1, rookTo: -1,
      castling: this.castling, ep: this.ep, half: this.half, full: this.full, turn: this.turn
    };
    const up = p.toUpperCase();
    this.b[m.from] = '';
    if (up === 'P' && m.to === this.ep && !st.captured && ((m.to & 7) !== (m.from & 7))) {
      const capSq = m.to + (this.turn === 'w' ? -8 : 8);
      st.epCap = true; st.epCapSq = capSq; st.epCapPiece = this.b[capSq];
      this.b[capSq] = '';
    }
    this.b[m.to] = m.promo ? (this.turn === 'w' ? m.promo.toUpperCase() : m.promo.toLowerCase()) : p;
    if (m.castle || (up === 'K' && Math.abs((m.to & 7) - (m.from & 7)) === 2)) {
      const rank = this.turn === 'w' ? 0 : 7;
      if ((m.to & 7) === 6) { st.rookFrom = rank * 8 + 7; st.rookTo = rank * 8 + 5; }
      else { st.rookFrom = rank * 8 + 0; st.rookTo = rank * 8 + 3; }
      this.b[st.rookTo] = this.b[st.rookFrom];
      this.b[st.rookFrom] = '';
    }
    let c = this.castling === '-' ? '' : this.castling;
    if (up === 'K') c = c.replace(this.turn === 'w' ? /K/g : /k/g, '');
    if (up === 'R') {
      if (this.turn === 'w') { if (m.from === 0) c = c.replace('Q', ''); if (m.from === 7) c = c.replace('K', ''); }
      else { if (m.from === 56) c = c.replace('q', ''); if (m.from === 63) c = c.replace('k', ''); }
    }
    if (st.captured && st.captured.toUpperCase() === 'R') {
      if (st.captured === 'R') { if (m.to === 0) c = c.replace('Q', ''); if (m.to === 7) c = c.replace('K', ''); }
      else { if (m.to === 56) c = c.replace('q', ''); if (m.to === 63) c = c.replace('k', ''); }
    }
    this.castling = c || '-';
    this.ep = (up === 'P' && Math.abs(m.to - m.from) === 16) ? (m.from + m.to) / 2 : -1;
    this.half = (up === 'P' || st.captured) ? 0 : this.half + 1;
    if (this.turn === 'b') this.full++;
    this.turn = this.turn === 'w' ? 'b' : 'w';
    m._undo = st;
    return st;
  }

  unmake(m) {
    const st = m._undo;
    if (!st) return;
    this.b[st.from] = st.piece;
    this.b[st.to] = st.captured;
    if (st.epCap) this.b[st.epCapSq] = st.epCapPiece;
    if (st.rookFrom >= 0) { this.b[st.rookFrom] = this.b[st.rookTo]; this.b[st.rookTo] = ''; }
    this.castling = st.castling;
    this.ep = st.ep;
    this.half = st.half;
    this.full = st.full;
    this.turn = st.turn;
  }

  generateLegal() {
    const res = [];
    const mover = this.turn;
    for (const m of this.generatePseudo()) {
      this.make(m);
      const k = this.kingSquare(mover);
      if (k >= 0 && !this.isAttacked(k, this.turn)) res.push(m);
      this.unmake(m);
    }
    return res;
  }

  toSan(m) {
    const p = this.b[m.from];
    const up = p.toUpperCase();
    const epCapture = up === 'P' && m.to === this.ep && !this.b[m.to] && ((m.to & 7) !== (m.from & 7));
    const cap = !!this.b[m.to] || epCapture;
    let s = '';
    if (up === 'K' && Math.abs((m.to & 7) - (m.from & 7)) === 2) {
      s = (m.to > m.from) ? 'O-O' : 'O-O-O';
    } else if (up === 'P') {
      if (cap) s = FILES[m.from & 7] + 'x' + sqName(m.to);
      else s = sqName(m.to);
      if (m.promo) s += '=' + m.promo.toUpperCase();
    } else {
      s = up;
      const rivals = this.generateLegal().filter(x => x.to === m.to && x.from !== m.from && this.b[x.from] === p);
      if (rivals.length) {
        const sameFile = rivals.some(x => (x.from & 7) === (m.from & 7));
        const sameRank = rivals.some(x => (x.from >> 3) === (m.from >> 3));
        if (!sameFile) s += FILES[m.from & 7];
        else if (!sameRank) s += ((m.from >> 3) + 1);
        else s += sqName(m.from);
      }
      if (cap) s += 'x';
      s += sqName(m.to);
    }
    this.make(m);
    const opp = this.turn;
    const k = this.kingSquare(opp);
    let suffix = '';
    if (k >= 0 && this.isAttacked(k, this.turn === 'w' ? 'b' : 'w')) {
      suffix = this.generateLegal().length ? '+' : '#';
    }
    this.unmake(m);
    return s + suffix;
  }

  sanToMove(san) {
    let s = String(san || '').trim();
    if (!s) return null;
    s = s.replace(/\s*e\.?p\.?$/i, '').replace(/[!?]+/g, '').replace(/[+#]+/g, '').replace(/0/g, 'O').replace(/[–—]/g, '-');
    s = s.replace(/=/g, '');
    const legal = this.generateLegal();
    for (const m of legal) {
      const cand = this.toSan(m).replace(/[+#]/g, '').replace(/=/g, '');
      if (cand === s) return m;
    }
    // last resort: match by destination + piece letter (handles figurine/annotated SAN)
    const mm = s.match(/^([KQRBN])?.*?([a-h][1-8])(?:=([QRBN])|([QRBN]))?$/);
    if (mm) {
      const piece = mm[1] || 'P';
      const to = nameSq(mm[2]);
      const promo = (mm[3] || mm[4] || '').toLowerCase();
      const hits = legal.filter(m => m.to === to && this.b[m.from].toUpperCase() === piece &&
        (!promo || (m.promo || '') === promo));
      if (hits.length === 1) return hits[0];
    }
    return null;
  }

  moveToUci(m) {
    return sqName(m.from) + sqName(m.to) + (m.promo ? m.promo.toLowerCase() : '');
  }

  uciToMove(uci) {
    const from = nameSq(uci.slice(0, 2));
    const to = nameSq(uci.slice(2, 4));
    const promo = uci.length > 4 ? uci[4].toLowerCase() : '';
    for (const m of this.generateLegal()) {
      if (m.from === from && m.to === to && (m.promo || '') === promo) return m;
    }
    return null;
  }

  // Perft — used by the self-test, not by gameplay.
  perft(depth) {
    if (depth === 0) return 1;
    let n = 0;
    const moves = this.generateLegal();
    if (depth === 1) return moves.length;
    for (const m of moves) {
      this.make(m);
      n += this.perft(depth - 1);
      this.unmake(m);
    }
    return n;
  }
}

class Game {
  constructor() { this.pos = new Position(); this.history = []; }
  reset() { this.pos = new Position(); this.history = []; }
  playSan(san) {
    const m = this.pos.sanToMove(san);
    if (!m) return null;
    const canon = this.pos.toSan(m).replace(/[+#]/g, '');
    this.pos.make(m);
    this.history.push(canon);
    return m;
  }
  playUci(uci) {
    const m = this.pos.uciToMove(uci);
    if (!m) return null;
    const canon = this.pos.toSan(m).replace(/[+#]/g, '');
    this.pos.make(m);
    this.history.push(canon);
    return m;
  }
  legal() { return this.pos.generateLegal(); }
}

const HCE = { Position, Game, START_FEN, sqName, nameSq, FILES, colorOf, isWhite };
global.__HCE = HCE;
if (typeof module !== 'undefined' && module.exports) module.exports = HCE;
})(typeof globalThis !== 'undefined' ? globalThis : this);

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

/* ==========================================================================
 * main.js — chess.com humanized engine (userscript body)
 * Requires: core.js (__HCE), humanizer.js (__HUMAN)
 * ========================================================================== */
(function () {
'use strict';

const HCE = globalThis.__HCE;
const HUMAN = globalThis.__HUMAN;
if (!HCE || !HUMAN) { console.error('[HCE] core/humanizer not loaded'); return; }
const { Position, Game } = HCE;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

/* ------------------------------------------------------------------ config */

const CFG_KEY = 'hce_cfg_v1';
const cfg = Object.assign({
  engineUrl: 'https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js',
  depth: 18,
  movetime: 1500,
  multipv: 5,
  slipRate: 1.2,      // percent
  temperature: 15,
  hintOnly: false,
  useBook: true,
  ourColor: 'auto',   // auto | w | b
  maxThinkMs: 12000
}, JSON.parse(localStorage.getItem(CFG_KEY) || '{}'));

function saveCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} }

/* ------------------------------------------------------------------ engine */

async function loadEngineText(url) {
  try {
    const res = await fetch(url);
    if (res.ok) return await res.text();
  } catch (e) { /* fall through to the userscript bridge */ }
  if (typeof GM_xmlhttpRequest === 'function') {
    return await new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'text',
        onload: r => (r.status === 0 || (r.status >= 200 && r.status < 300))
          ? resolve(r.responseText) : reject(new Error('GM HTTP ' + r.status)),
        onerror: () => reject(new Error('GM request failed'))
      });
    });
  }
  throw new Error('engine fetch blocked (CSP)');
}

class Engine {
  constructor() {
    this.worker = null;
    this.ready = false;
    this.lines = {};
    this.searching = false;
    this._resolve = null;
    this.waiters = [];
    this.lastInfo = null;
  }

  waitFor(pred, timeoutMs) {
    return new Promise((resolve, reject) => {
      const entry = { pred, resolve };
      this.waiters.push(entry);
      setTimeout(() => {
        const i = this.waiters.indexOf(entry);
        if (i >= 0) { this.waiters.splice(i, 1); reject(new Error('engine timeout')); }
      }, timeoutMs || 20000);
    });
  }

  async start(onStatus) {
    if (this.worker) return this;
    onStatus && onStatus('fetching engine…');
    const code = await loadEngineText(cfg.engineUrl);
    onStatus && onStatus('booting engine…');
    const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    this.worker = new Worker(blobUrl);
    this.worker.onmessage = ev => {
      let d = ev.data;
      if (typeof d !== 'string') d = (d && (d.data || d.message)) || String(d);
      this.handle(String(d));
    };
    this.worker.onerror = e => console.error('[HCE] worker', e.message || e);
    this.send('uci');
    await this.waitFor(l => l.trim() === 'uciok');
    this.send('setoption name Threads value 1');
    this.send('setoption name Hash value 32');
    this.send('setoption name MultiPV value ' + cfg.multipv);
    this.send('isready');
    await this.waitFor(l => l.trim() === 'readyok');
    this.ready = true;
    return this;
  }

  send(cmd) { if (this.worker) this.worker.postMessage(cmd); }

  handle(line) {
    if (line.startsWith('info') && this.searching && this.parseInfo(line)) return;
    if (line.startsWith('bestmove') && this.searching) {
      this.searching = false;
      const resolve = this._resolve;
      this._resolve = null;
      resolve && resolve(this.collect());
      return;
    }
    for (let i = 0; i < this.waiters.length; i++) {
      let hit = false;
      try { hit = this.waiters[i].pred(line); } catch (e) {}
      if (hit) { const w = this.waiters.splice(i, 1)[0]; w.resolve(line); return; }
    }
  }

  parseInfo(line) {
    if (!/\bpv\b/.test(line) || !/\bdepth\b/.test(line)) return false;
    const dm = line.match(/ depth (\d+)/);
    const sm = line.match(/score (cp|mate) (-?\d+)/);
    if (!dm || !sm) return false;
    const mm = line.match(/multipv (\d+)/);
    const idx = mm ? +mm[1] : 1;
    const pv = line.split(' pv ')[1];
    if (!pv) return false;
    const uci = pv.trim().split(/\s+/)[0];
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return false;
    const rec = this.lines[idx] || { idx };
    rec.depth = +dm[1];
    rec.uci = uci;
    if (sm[1] === 'cp') { rec.cp = +sm[2]; rec.mate = null; }
    else { rec.mate = +sm[2]; rec.cp = null; }
    this.lines[idx] = rec;
    this.lastInfo = line;
    return true;
  }

  collect() {
    const arr = Object.keys(this.lines).map(k => this.lines[k]).filter(l => l && l.uci);
    arr.sort((a, b) => a.idx - b.idx);
    return arr;
  }

  analyse(fen, opts) {
    const depth = opts.depth, movetime = opts.movetime, multipv = opts.multipv;
    return new Promise((resolve) => {
      this.lines = {};
      this.searching = true;
      this._resolve = resolve;
      this.send('setoption name MultiPV value ' + multipv);
      this.send('position fen ' + fen);
      this.send('go depth ' + depth + ' movetime ' + movetime);
      setTimeout(() => {
        if (this.searching && this._resolve === resolve) {
          this.send('stop');
          setTimeout(() => {
            if (this.searching && this._resolve === resolve) {
              this.searching = false; this._resolve = null;
              resolve(this.collect());
            }
          }, 1200);
        }
      }, movetime + 25000);
    });
  }
}

/* -------------------------------------------------------------- DOM access */

function getBoard() {
  return document.querySelector('wc-chess-board') ||
         document.querySelector('chess-board') ||
         document.querySelector('#board-single') ||
         document.querySelector('.board');
}

function isFlipped(board) {
  return !!(board && (board.classList.contains('flipped') || board.getAttribute('data-flipped') === 'true'));
}

const FIGURINE = { '♔': 'K', '♕': 'Q', '♖': 'R', '♗': 'B', '♘': 'N', '♙': '', '♚': 'K', '♛': 'Q', '♜': 'R', '♝': 'B', '♞': 'N', '♟': '' };

function cleanToken(raw) {
  let t = String(raw || '');
  for (const k in FIGURINE) t = t.split(k).join(FIGURINE[k]);
  t = t.replace(/\u00a0/g, ' ').replace(/[¬…]/g, '');
  t = t.replace(/\b\d+\.(\.\.)?\s*/g, ' ').trim();
  t = t.replace(/[!?]+/g, '');
  t = t.replace(/[^A-Za-z0-9=+\-#\s]/g, ' ');
  t = t.trim().split(/\s+/).filter(Boolean).pop() || '';
  return t;
}

function readMoveList() {
  let nodes = Array.from(document.querySelectorAll(
    '.move-list [data-ply], wc-move-list [data-ply], .vertical-move-list [data-ply], .node-list [data-ply]'));
  if (!nodes.length) nodes = Array.from(document.querySelectorAll('[data-ply]'));
  if (!nodes.length) return null;
  nodes.sort((a, b) => (+a.dataset.ply || 0) - (+b.dataset.ply || 0));
  const sans = [];
  for (const n of nodes) {
    const fig = n.getAttribute('data-figurine');
    const text = fig || n.textContent || n.getAttribute('aria-label') || '';
    const tok = cleanToken(text);
    if (tok) sans.push(tok);
  }
  return sans;
}

function readBoardDom() {
  const board = getBoard();
  if (!board) return null;
  const pieces = Array.from(board.querySelectorAll('.piece'));
  if (!pieces.length) return null;
  const map = new Array(64).fill('');
  for (const el of pieces) {
    const cls = String(el.className || '');
    const sm = cls.match(/square-([1-8])([1-8])/);
    if (!sm) continue;
    const f = +sm[1] - 1, r = +sm[2] - 1;
    let code = '';
    const dp = el.getAttribute('data-piece');
    if (dp && /^[wb][pnbrqk]$/i.test(dp)) {
      code = dp[0].toLowerCase() === 'w' ? dp[1].toUpperCase() : dp[1].toLowerCase();
    } else {
      const pm = cls.match(/\b([wb])([pnbrqk])\b/);
      if (pm) code = pm[1] === 'w' ? pm[2].toUpperCase() : pm[2];
    }
    if (code) map[r * 8 + f] = code;
  }
  return map;
}

function boardMatches(pos) {
  const dom = readBoardDom();
  if (!dom) return true; // nothing to compare against
  for (let i = 0; i < 64; i++) if ((dom[i] || '') !== (pos.b[i] || '')) return false;
  return true;
}

/* ------------------------------------------------------------- interaction */

function fire(el, type, x, y) {
  const down = /down|move/.test(type);
  const init = {
    bubbles: true, cancelable: true, composed: true, view: window,
    clientX: x, clientY: y, screenX: x, screenY: y,
    button: 0, buttons: down ? 1 : 0,
    pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1,
    pressure: down ? 0.5 : 0
  };
  const ev = type.startsWith('pointer') ? new PointerEvent(type, init) : new MouseEvent(type, init);
  el.dispatchEvent(ev);
}

function squarePoint(sqIdx) {
  const board = getBoard();
  if (!board) return null;
  const rect = board.getBoundingClientRect();
  const size = rect.width / 8;
  const f = sqIdx & 7, r = sqIdx >> 3;
  const flipped = isFlipped(board);
  const col = flipped ? 7 - f : f;
  const row = flipped ? r : 7 - r;
  return {
    x: rect.left + (col + 0.5) * size + rnd(-1.5, 1.5),
    y: rect.top + (row + 0.5) * size + rnd(-1.5, 1.5),
    rect, size
  };
}

async function clickSquare(sqIdx) {
  const p = squarePoint(sqIdx);
  if (!p) throw new Error('board not found');
  await sleep(rnd(45, 120)); // cursor travel
  const el = document.elementFromPoint(p.x, p.y) || getBoard();
  fire(el, 'pointermove', p.x, p.y);
  fire(el, 'mousemove', p.x, p.y);
  fire(el, 'pointerdown', p.x, p.y);
  fire(el, 'mousedown', p.x, p.y);
  await sleep(rnd(25, 65));
  fire(el, 'pointerup', p.x, p.y);
  fire(el, 'mouseup', p.x, p.y);
  fire(el, 'click', p.x, p.y);
}

async function clickPromotion(color) {
  const sel = color === 'w'
    ? '.promotion-window .wq, .promotion-piece.wq, [class*="promotion"] [class*="wq"], [class*="promotion"] .queen.w'
    : '.promotion-window .bq, .promotion-piece.bq, [class*="promotion"] [class*="bq"], [class*="promotion"] .queen.b';
  for (let i = 0; i < 12; i++) {
    const el = document.querySelector(sel);
    if (el) { el.click(); return true; }
    await sleep(90);
  }
  return false;
}

async function clickMove(m, pos) {
  const color = pos.turn;
  await clickSquare(m.from);
  await sleep(rnd(90, 260));
  await clickSquare(m.to);
  if (m.promo) await clickPromotion(color);
}

/* -------------------------------------------------------------- hint layer */

function highlight(sqFrom, sqTo, ms) {
  const a = squarePoint(sqFrom), b = squarePoint(sqTo);
  if (!a || !b) return;
  for (const p of [a, b]) {
    const d = document.createElement('div');
    d.style.cssText = `position:fixed;left:${p.x - p.size * 0.42}px;top:${p.y - p.size * 0.42}px;` +
      `width:${p.size * 0.84}px;height:${p.size * 0.84}px;border:2px solid #4ade80;` +
      `border-radius:6px;pointer-events:none;z-index:2147483646;opacity:.9;box-sizing:border-box;`;
    document.body.appendChild(d);
    setTimeout(() => d.remove(), ms || 1400);
  }
}

/* -------------------------------------------------------------------- panel */

let panelRoot, statusEl, dotEl, btnToggle, btnHint, btnColor, btnBook;

function buildPanel() {
  const host = document.createElement('div');
  host.id = 'hce-panel';
  host.style.cssText = 'position:fixed;top:70px;right:10px;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      .wrap{font:12px/1.35 ui-monospace,Menlo,Consolas,monospace;color:#e8e8e8;background:#16181d;
        border:1px solid #2c313a;border-radius:10px;padding:9px 10px;width:208px;
        box-shadow:0 8px 28px rgba(0,0,0,.5)}
      .title{display:flex;justify-content:space-between;align-items:center;font-weight:700;letter-spacing:.06em;
        color:#9ff0b5;margin-bottom:6px}
      .dot{width:8px;height:8px;border-radius:50%;background:#555}
      .dot.on{background:#4ade80;box-shadow:0 0 8px #4ade80}
      .row{display:flex;gap:6px;margin:5px 0}
      button{flex:1;background:#232832;color:#dfe6ef;border:1px solid #333b48;border-radius:6px;
        padding:5px 6px;font:inherit;cursor:pointer}
      button:hover{background:#2c3340}
      button.on{background:#1e3a2a;border-color:#2f6b47;color:#9ff0b5}
      label{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0;color:#9aa6b5}
      input{width:64px;background:#0f1116;color:#dfe6ef;border:1px solid #333b48;border-radius:5px;padding:2px 4px;
        font:inherit;text-align:right}
      #status{margin-top:6px;color:#9aa6b5;white-space:pre-wrap;word-break:break-word;max-height:74px;overflow:auto}
    </style>
    <div class="wrap">
      <div class="title"><span>HCE — human GM</span><span class="dot" id="dot"></span></div>
      <div class="row">
        <button id="toggle">Start</button>
        <button id="hint">Hint</button>
      </div>
      <div class="row">
        <button id="color">Color: auto</button>
        <button id="book">Book: on</button>
      </div>
      <label>Depth <input id="depth" type="number" min="8" max="28" value="${cfg.depth}"></label>
      <label>MultiPV <input id="multipv" type="number" min="2" max="8" value="${cfg.multipv}"></label>
      <label>Slip % <input id="slip" type="number" min="0" max="10" step="0.1" value="${cfg.slipRate}"></label>
      <div id="status">idle</div>
    </div>`;
  document.body.appendChild(host);
  panelRoot = root;
  statusEl = root.getElementById('status');
  dotEl = root.getElementById('dot');
  btnToggle = root.getElementById('toggle');
  btnHint = root.getElementById('hint');
  btnColor = root.getElementById('color');
  btnBook = root.getElementById('book');

  btnToggle.onclick = () => { running ? stop() : start(); };
  btnHint.onclick = () => { hintOnce(); };
  btnColor.onclick = () => {
    cfg.ourColor = cfg.ourColor === 'auto' ? 'w' : cfg.ourColor === 'w' ? 'b' : 'auto';
    saveCfg(); refreshButtons(); setStatus('color: ' + cfg.ourColor);
  };
  btnBook.onclick = () => { cfg.useBook = !cfg.useBook; saveCfg(); refreshButtons(); };
  root.getElementById('depth').oninput = e => { cfg.depth = Math.max(8, Math.min(28, +e.target.value || 18)); saveCfg(); };
  root.getElementById('multipv').oninput = e => { cfg.multipv = Math.max(2, Math.min(8, +e.target.value || 5)); saveCfg(); };
  root.getElementById('slip').oninput = e => { cfg.slipRate = Math.max(0, Math.min(10, +e.target.value || 0)); saveCfg(); HUMAN.CFG.blunderRate = cfg.slipRate / 100; };
  refreshButtons();
}

function refreshButtons() {
  if (!btnColor) return;
  btnColor.textContent = 'Color: ' + cfg.ourColor;
  btnBook.textContent = 'Book: ' + (cfg.useBook ? 'on' : 'off');
  btnBook.classList.toggle('on', cfg.useBook);
  btnToggle.textContent = running ? 'Stop' : 'Start';
  btnToggle.classList.toggle('on', running);
}

function setStatus(t) { if (statusEl) statusEl.textContent = t; }

/* ------------------------------------------------------------------- state */

let engine = null;
let running = false;
let thinking = false;
let lastKey = '';
let settleTimer = null;
let game = new Game();
let book = null;
let moveSerial = 0;
let ourColor = 'w';
let stats = { moves: 0, slip: 0, book: 0 };

function detectColor() {
  if (cfg.ourColor === 'w' || cfg.ourColor === 'b') return cfg.ourColor;
  const b = getBoard();
  return isFlipped(b) ? 'b' : 'w';
}

function buildGame(sans) {
  const g = new Game();
  let ok = 0;
  for (const s of sans) {
    if (g.playSan(s)) ok++;
    else break;
  }
  return { game: g, ok, total: sans.length };
}

/* ------------------------------------------------------------------- logic */

async function ensureEngine() {
  if (engine && engine.ready) return engine;
  engine = new Engine();
  await engine.start(setStatus);
  return engine;
}

async function analysePosition(pos) {
  const started = performance.now();
  const fen = pos.fen();
  setStatus('thinking…');
  const lines = await engine.analyse(fen, {
    multipv: Math.max(2, cfg.multipv),
    depth: cfg.depth,
    movetime: cfg.movetime
  });
  const cands = [];
  for (const l of lines) {
    const m = pos.uciToMove(l.uci);
    if (!m) continue;
    cands.push({ uci: l.uci, cp: l.cp, mate: l.mate, san: pos.toSan(m) });
  }
  if (!cands.length) return { pick: null, cands, spread: 0, elapsed: performance.now() - started };
  cands.sort((a, b) => HUMAN.lineToCp(b) - HUMAN.lineToCp(a));
  const pick = HUMAN.choose(cands, {
    legalCount: pos.generateLegal().length,
    inCheck: pos.inCheck()
  });
  const spread = cands.length > 1 ? HUMAN.lineToCp(cands[0]) - HUMAN.lineToCp(cands[1]) : 999;
  return { pick, cands, spread, elapsed: performance.now() - started };
}

async function chooseMove(pos, history) {
  // 1) opening book
  if (cfg.useBook && book) {
    const b = book.next(history);
    if (b) {
      const m = pos.sanToMove(b.san);
      if (m) return { move: m, kind: 'book', label: b.name, spread: 0, elapsed: 0 };
    }
  }
  // 2) engine + humanizer
  const a = await analysePosition(pos);
  if (!a.pick) return null;
  const m = pos.uciToMove(a.pick.uci);
  if (!m) return null;
  return { move: m, kind: a.pick.kind, loss: a.pick.loss, spread: a.spread, elapsed: a.elapsed, cands: a.cands };
}

async function playOurTurn() {
  if (!running || thinking) return;
  thinking = true;
  const serial = ++moveSerial;
  try {
    const pos = game.pos;
    if (pos.turn !== ourColor) return;
    if (pos.generateLegal().length === 0) { setStatus('game over'); return; }

    HUMAN.CFG.blunderRate = cfg.slipRate / 100;
    const choice = await chooseMove(pos, game.history);
    if (!choice || serial !== moveSerial || !running) return;

    // timing: total target think, minus time already spent analysing
    const clock = readClockMs(ourColor);
    let target = HUMAN.thinkTime({
      spread: choice.spread,
      forced: pos.generateLegal().length === 1,
      book: choice.kind === 'book',
      inCheck: pos.inCheck(),
      clockMs: clock,
      legalCount: pos.generateLegal().length
    });
    target = Math.min(target, cfg.maxThinkMs);
    const spent = choice.elapsed || 0;
    const wait = Math.max(120, target - spent);
    setStatus((choice.kind === 'book' ? 'book: ' + choice.label + ' → ' : choice.kind + ' ') +
      pos.toSan(choice.move) + (choice.loss ? ` (−${choice.loss}cp)` : '') + `\nwaiting ${(wait / 1000).toFixed(1)}s`);
    await sleep(wait);
    if (serial !== moveSerial || !running) return;

    const san = pos.toSan(choice.move);
    if (cfg.hintOnly) {
      highlight(choice.move.from, choice.move.to, 1800);
      setStatus('hint ' + san + (choice.kind === 'book' ? ' (' + choice.label + ')' : ''));
      return;
    }

    await clickMove(choice.move, pos);
    stats.moves++;
    if (choice.kind === 'slip') stats.slip++;
    if (choice.kind === 'book') stats.book++;
    setStatus(`played ${san}  [${choice.kind}]  #${stats.moves}`);

    // verify the move landed; retry once if the board ignored the click
    await sleep(650);
    const after = readMoveList();
    if (after && !after.map(cleanToken).includes(san)) {
      const cur = readMoveList();
      const g = cur ? buildGame(cur) : null;
      if (g && g.game.history[g.game.history.length - 1] === san.replace(/[+#]/g, '')) return;
      if (!engine.searching) {
        setStatus('click not registered — retrying ' + san);
        await clickMove(choice.move, pos);
      }
    }
  } catch (err) {
    console.error('[HCE]', err);
    setStatus('error: ' + (err && err.message ? err.message : err));
  } finally {
    thinking = false;
  }
}

function readClockMs(color) {
  // chess.com clocks carry clock-white / clock-black classes; fall back to 3 min
  try {
    const cls = color === 'w' ? 'clock-white' : 'clock-black';
    const el = document.querySelector('.' + cls + ' .clock-time-monospace') ||
               document.querySelector('.' + cls);
    if (!el) return 180000;
    const txt = (el.textContent || '').trim();
    const m = txt.match(/(\d+):(\d{2})/);
    if (m) return (+m[1]) * 60000 + (+m[2]) * 1000;
  } catch (e) {}
  return 180000;
}

/* -------------------------------------------------------------------- loops */

function tick() {
  if (!running || thinking) return;
  const raw = readMoveList();
  if (!raw) return;
  const sans = raw.map(cleanToken).filter(Boolean);
  const key = sans.join(' ');
  if (key === lastKey) return;
  lastKey = key;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => onSettled(sans), 480);
}

function onSettled(sans) {
  if (!running) return;
  const built = buildGame(sans);
  if (built.ok !== built.total) { setStatus('move list parse ' + built.ok + '/' + built.total + ' — waiting'); return; }
  game = built.game;
  ourColor = detectColor();
  if (game.pos.turn !== ourColor) { setStatus('opponent to move'); return; }
  // sanity check against the rendered board
  if (!boardMatches(game.pos)) {
    setStatus('board/DOM mismatch — resync pending');
    // try to repair en-passant/castling drift by trusting the DOM pieces
    const dom = readBoardDom();
    if (dom) {
      const fen = game.pos.fen().split(' ');
      fen[0] = boardToFen(dom);
      fen[1] = game.pos.turn;
      const fixed = new Position(fen.join(' '));
      if (fixed.generateLegal().length) game.pos = fixed;
    }
  }
  playOurTurn();
}

function boardToFen(map) {
  let s = '';
  for (let r = 7; r >= 0; r--) {
    let empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = map[r * 8 + f];
      if (!p) { empty++; continue; }
      if (empty) { s += empty; empty = 0; }
      s += p;
    }
    if (empty) s += empty;
    if (r) s += '/';
  }
  return s;
}

async function hintOnce() {
  const raw = readMoveList();
  if (!raw) { setStatus('no move list'); return; }
  const built = buildGame(raw.map(cleanToken).filter(Boolean));
  game = built.game;
  ourColor = detectColor();
  try {
    await ensureEngine();
    const pos = game.pos.clone();
    const choice = await chooseMove(pos, game.history);
    if (!choice) { setStatus('no move'); return; }
    highlight(choice.move.from, choice.move.to, 2500);
    setStatus('hint ' + pos.toSan(choice.move));
  } catch (e) { setStatus('hint error: ' + e.message); }
}

/* ------------------------------------------------------------- start / stop */

async function start() {
  if (running) return;
  try {
    setStatus('starting…');
    await ensureEngine();
    book = book || new HUMAN.OpeningBook(Position, HUMAN.BOOK);
    if (book.dropped.length) console.warn('[HCE] dropped book lines', book.dropped);
    running = true;
    lastKey = '';
    stats = { moves: 0, slip: 0, book: 0 };
    ourColor = detectColor();
    refreshButtons();
    dotEl.classList.add('on');
    setStatus('running — color ' + ourColor + ' — book ' + book.lines.length + ' lines');
    if (!tickTimer) tickTimer = setInterval(tick, 300);
  } catch (e) {
    console.error('[HCE] start failed', e);
    setStatus('start failed: ' + e.message);
  }
}

function stop() {
  running = false;
  refreshButtons();
  if (dotEl) dotEl.classList.remove('on');
  setStatus('stopped');
}

let tickTimer = null;

/* --------------------------------------------------------------------- boot */

function boot() {
  buildPanel();
  HUMAN.CFG.blunderRate = cfg.slipRate / 100;
  HUMAN.CFG.temperature = cfg.temperature;
  setStatus('idle — press Start');
  console.log('[HCE] panel mounted; board =', !!getBoard());
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();

// expose for console tinkering
globalThis.HCE = { cfg, start, stop, hintOnce, get game() { return game; }, get engine() { return engine; }, readMoveList, readBoardDom, getBoard };
})();

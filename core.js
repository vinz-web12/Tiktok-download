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

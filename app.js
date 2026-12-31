/* ==========================================================================
 * app.js — HCE web app: play humanized Stockfish in the browser
 * Depends on core.js (__HCE) and humanizer.js (__HUMAN)
 * ========================================================================== */
(function () {
'use strict';

const HCE = globalThis.__HCE;
const HUMAN = globalThis.__HUMAN;
if (!HCE || !HUMAN) { document.body.innerHTML = '<pre style="padding:20px">core.js / humanizer.js tidak termuat</pre>'; return; }
const { Position, Game } = HCE;

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const GLYPH = { K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘', P: '♙', k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/* ------------------------------------------------------------------ engine */

const ENGINE_URLS = ['./stockfish.js', 'https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js'];

async function loadEngineText() {
  let lastErr = null;
  for (const url of ENGINE_URLS) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      if (text.length < 50000) throw new Error('bukan engine (' + text.length + ' bytes)');
      return { url, text };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('engine tidak ditemukan');
}

class Engine {
  constructor() {
    this.worker = null;
    this.ready = false;
    this.lines = {};
    this.searching = false;
    this._resolve = null;
    this.waiters = [];
    this.version = '';
    this.serial = 0;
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

  send(cmd) { if (this.worker) this.worker.postMessage(cmd); }

  async start(onStatus) {
    onStatus && onStatus('memuat Stockfish (1.5 MB)…');
    const { url, text } = await loadEngineText();
    const blobUrl = URL.createObjectURL(new Blob([text], { type: 'application/javascript' }));
    this.worker = new Worker(blobUrl);
    this.worker.onmessage = ev => {
      let d = ev.data;
      if (typeof d !== 'string') d = (d && (d.data || d.message)) || String(d);
      this.handle(String(d));
    };
    this.worker.onerror = e => console.error('[HCE engine]', e.message || e);
    this.send('uci');
    const idLine = await this.waitFor(l => l.trim() === 'uciok', 30000);
    this.send('setoption name Threads value 1');
    this.send('setoption name Hash value 32');
    this.send('setoption name MultiPV value 5');
    this.send('isready');
    await this.waitFor(l => l.trim() === 'readyok', 30000);
    this.ready = true;
    this.version = this.version || 'Stockfish';
    onStatus && onStatus('engine siap · ' + url.replace(/^https?:\/\//, '').slice(0, 42));
    return this;
  }

  handle(line) {
    if (line.startsWith('id name ') && !this.version) this.version = line.slice(8).trim();
    if (line.startsWith('info') && this.searching && this.parseInfo(line)) return;
    if (line.startsWith('bestmove') && this.searching) {
      this.searching = false;
      const resolve = this._resolve;
      this._resolve = null;
      if (resolve) resolve();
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
    return true;
  }

  collect() {
    const arr = Object.keys(this.lines).map(k => this.lines[k]).filter(l => l && l.uci);
    arr.sort((a, b) => a.idx - b.idx);
    return arr;
  }

  analyse(fen, opts) {
    const depth = opts.depth, movetime = opts.movetime, multipv = opts.multipv;
    const serial = ++this.serial;
    return new Promise((resolve) => {
      this.lines = {};
      this.searching = true;
      this._resolve = () => resolve(this.collect());
      this.send('setoption name MultiPV value ' + multipv);
      this.send('position fen ' + fen);
      this.send('go depth ' + depth + ' movetime ' + movetime);
      setTimeout(() => {
        if (this.searching && this.serial === serial) {
          this.send('stop');
          setTimeout(() => {
            if (this.searching && this.serial === serial) {
              this.searching = false;
              const r = this._resolve; this._resolve = null;
              if (r) r();
            }
          }, 1500);
        }
      }, movetime + 30000);
    });
  }
}

/* ------------------------------------------------------------------- state */

const S = {
  game: new Game(),
  sanLog: [],
  orientation: 'w',
  humanColor: 'w',
  selected: -1,
  lastMove: null,
  thinking: false,
  over: false,
  overText: '',
  promoOpen: false,
  gen: 0,
  engineReady: false,
  book: null,
  evalCp: 0,
  stats: { moves: 0, lossSum: 0, slips: 0, book: 0, humanPicks: 0 },
  cfg: { depth: 18, multipv: 5, slip: 1.2, speed: 1, book: true, movetime: 1500 }
};
let engine = null;

/* --------------------------------------------------------------- rendering */

const boardEl = $('board');
const sqEls = [];

function buildBoard() {
  boardEl.innerHTML = '';
  sqEls.length = 0;
  for (let d = 0; d < 64; d++) {
    const el = document.createElement('div');
    el.className = 'sq';
    el.addEventListener('click', () => onSquareClick(d));
    boardEl.appendChild(el);
    sqEls.push(el);
  }
  window.addEventListener('resize', () => render());
}

function dispToBoard(d) {
  const row = d >> 3, col = d & 7;
  if (S.orientation === 'w') return (7 - row) * 8 + col;
  return row * 8 + (7 - col);
}

function render() {
  const pos = S.game.pos;
  const flipped = S.orientation === 'b';
  const rect = boardEl.getBoundingClientRect();
  boardEl.style.setProperty('--sq', (rect.width / 8) + 'px');

  const kingSq = pos.kingSquare(pos.turn);
  const inCheck = kingSq >= 0 && pos.isAttacked(kingSq, pos.turn === 'w' ? 'b' : 'w');
  const legal = S.selected >= 0 ? pos.generateLegal().filter(m => m.from === S.selected) : [];

  for (let d = 0; d < 64; d++) {
    const row = d >> 3, col = d & 7;
    const r = flipped ? row : 7 - row;
    const f = flipped ? 7 - col : col;
    const i = r * 8 + f;
    const el = sqEls[d];
    let cls = 'sq ' + (((r + f) & 1) ? 'light' : 'dark');
    if (i === S.selected) cls += ' sel';
    if (S.lastMove && (i === S.lastMove.from || i === S.lastMove.to)) cls += ' last';
    if (inCheck && i === kingSq) cls += ' check';
    const t = legal.find(m => m.to === i);
    if (t) cls += (pos.b[i] || t.ep ? ' target capture' : ' target');
    el.className = cls;

    const p = pos.b[i];
    let html = '';
    if (p) html += `<span class="piece ${p === p.toUpperCase() ? 'w' : 'b'}">${GLYPH[p]}</span>`;
    if (row === 7) html += `<span class="coord cf">${'abcdefgh'[f]}</span>`;
    if (col === 0) html += `<span class="coord cr">${r + 1}</span>`;
    el.innerHTML = html;
  }
  setTurnText();
}

function setTurnText() {
  const pos = S.game.pos;
  const dot = $('turnDot'), txt = $('turnText');
  if (!dot || !txt) return;
  dot.className = 'turnDot' + (pos.turn === 'b' ? ' b' : '');
  if (S.over) txt.textContent = S.overText || 'game over';
  else txt.textContent = (pos.turn === 'w' ? 'Putih' : 'Hitam') + ' jalan' +
    (pos.turn === S.humanColor ? ' (kamu)' : ' (engine)') + (S.thinking ? ' — berpikir…' : '');
}

function renderMoves() {
  const el = $('movelist');
  if (!S.sanLog.length) { el.innerHTML = '<span class="muted">belum ada langkah</span>'; return; }
  let html = '';
  for (let i = 0; i < S.sanLog.length; i += 2) {
    html += `<span class="num">${i / 2 + 1}.</span>`;
    html += `<span class="mv${i === S.sanLog.length - 1 ? ' cur' : ''}">${S.sanLog[i]}</span>`;
    if (S.sanLog[i + 1]) html += `<span class="mv${i + 1 === S.sanLog.length - 1 ? ' cur' : ''}">${S.sanLog[i + 1]}</span>`;
  }
  el.innerHTML = html;
  el.scrollTop = el.scrollHeight;
}

function updateStats() {
  const st = S.stats;
  $('stMoves').textContent = st.moves || 0;
  $('stAcpl').textContent = st.moves ? Math.round(st.lossSum / st.moves) : 0;
  $('stSlips').textContent = st.slips || 0;
  $('stBook').textContent = st.book || 0;
}

function setStatus(t) { $('status').textContent = t; }

function setEval(cpWhitePov, bestLine) {
  S.evalCp = cpWhitePov;
  let txt, pct;
  const mate = bestLine && bestLine.mate !== null && bestLine.mate !== undefined ? bestLine.mate : null;
  if (mate !== null && Math.abs(mate) <= 15) {
    // mate value is side-to-move POV, convert sign for white POV
    const signed = (S.game.pos.turn === 'w' ? mate : -mate);
    txt = (signed > 0 ? '+M' : '-M') + Math.abs(mate);
    pct = signed > 0 ? 100 : 0;
  } else {
    const n = clamp(cpWhitePov / 100, -99, 99);
    txt = (n > 0 ? '+' : '') + n.toFixed(1);
    pct = 100 / (1 + Math.exp(-cpWhitePov / 380));
  }
  const fill = $('evalfill');
  fill.style.width = clamp(pct, 2, 98) + '%';
  fill.style.background = cpWhitePov >= 0
    ? 'linear-gradient(90deg,#cbd5e1,#f8fafc)'
    : 'linear-gradient(90deg,#1e293b,#334155)';
  $('evalnum').textContent = txt;
}

function renderCands(pick, cands, pos) {
  const el = $('cands');
  if (!cands || !cands.length) { el.innerHTML = '<span class="muted">tidak ada kandidat</span>'; return; }
  const best = HUMAN.lineToCp(cands[0]);
  let html = '';
  cands.slice(0, 6).forEach(c => {
    const cp = HUMAN.lineToCp(c);
    const loss = best - cp;
    const chosen = pick && pick.uci === c.uci;
    const cls = cp >= 0 ? 'pos' : 'neg';
    const label = c.mate !== null && c.mate !== undefined ? 'M' + c.mate : (cp >= 0 ? '+' : '') + (cp / 100).toFixed(2);
    html += `<div class="candrow${chosen ? ' chosen' : ''}">
      <span class="san">${chosen ? '▶ ' : '&nbsp;&nbsp;'}${c.san}</span>
      <span class="cp ${cls}">${label}${loss > 0 ? ' (−' + Math.round(loss) + ')' : ''}</span>
    </div>`;
  });
  el.innerHTML = html;
}

/* --------------------------------------------------------------- game flow */

function rebuild() {
  const g = new Game();
  for (const s of S.sanLog) { if (!g.playSan(s)) break; }
  S.game = g;
}

function checkEnd() {
  const pos = S.game.pos;
  const legal = pos.generateLegal();
  if (legal.length === 0) {
    S.over = true;
    S.overText = pos.inCheck(pos.turn)
      ? (pos.turn === 'w' ? 'Hitam menang (skakmat)' : 'Putih menang (skakmat)')
      : 'Remis (stalemate)';
  } else if (pos.half >= 100) {
    S.over = true; S.overText = 'Remis (aturan 50 langkah)';
  } else {
    const ps = pos.b.filter(Boolean);
    if (ps.length === 2) { S.over = true; S.overText = 'Remis (materi kurang)'; }
    else if (ps.length === 3 && ps.some(p => p.toUpperCase() === 'N' || p.toUpperCase() === 'B')) {
      S.over = true; S.overText = 'Remis (materi kurang)';
    }
  }
  if (S.over) showBanner(S.overText);
}

function applyMove(m) {
  const pos = S.game.pos;
  const san = pos.toSan(m);
  S.lastMove = { from: m.from, to: m.to };
  S.selected = -1;
  S.sanLog.push(san);
  rebuild();
  render(); renderMoves(); updateStats();
  checkEnd();
  if (S.over) setTurnText();
}

function showBanner(text) {
  const b = $('banner');
  b.textContent = text;
  b.classList.remove('hidden');
}
function hideBanner() { $('banner').classList.add('hidden'); }

/* ------------------------------------------------------------------- input */

function onSquareClick(d) {
  if (S.thinking || S.over || S.promoOpen) return;
  if (!S.engineReady) { setStatus('engine belum siap — tunggu sebentar'); return; }
  const pos = S.game.pos;
  if (pos.turn !== S.humanColor) return;
  const i = dispToBoard(d);
  const legal = pos.generateLegal();

  if (S.selected >= 0) {
    const matches = legal.filter(m => m.from === S.selected && m.to === i);
    if (matches.length) {
      if (matches.length > 1 || matches[0].promo) { openPromo(matches); return; }
      S.selected = -1;
      applyMove(matches[0]);
      if (!S.over) engineTurn();
      return;
    }
  }
  const p = pos.b[i];
  if (p && ((p >= 'A' && p <= 'Z') ? 'w' : 'b') === S.humanColor) {
    S.selected = i;
    render();
    return;
  }
  S.selected = -1;
  render();
}

function openPromo(matches) {
  S.promoOpen = true;
  const box = $('promo');
  box.innerHTML = '';
  const order = ['q', 'r', 'b', 'n'];
  for (const pr of order) {
    const m = matches.find(x => x.promo === pr);
    if (!m) continue;
    const btn = document.createElement('button');
    const isW = S.game.pos.turn === 'w';
    btn.textContent = GLYPH[isW ? pr.toUpperCase() : pr];
    btn.title = pr.toUpperCase();
    btn.onclick = () => {
      S.promoOpen = false;
      box.classList.add('hidden');
      const chosen = matches.find(x => x.promo === pr);
      if (chosen) { applyMove(chosen); if (!S.over) engineTurn(); }
    };
    box.appendChild(btn);
  }
  box.classList.remove('hidden');
}

/* -------------------------------------------------------------- engine turn */

async function analysePosition(pos) {
  const started = performance.now();
  const lines = await engine.analyse(pos.fen(), {
    depth: S.cfg.depth,
    movetime: S.cfg.movetime,
    multipv: S.cfg.multipv
  });
  const cands = [];
  for (const l of lines) {
    const m = pos.uciToMove(l.uci);
    if (!m) continue;
    cands.push({ uci: l.uci, cp: l.cp, mate: l.mate, san: pos.toSan(m) });
  }
  if (!cands.length) return { pick: null, cands: [], spread: 0, elapsed: performance.now() - started };
  cands.sort((a, b) => HUMAN.lineToCp(b) - HUMAN.lineToCp(a));
  HUMAN.CFG.blunderRate = S.cfg.slip / 100;
  const pick = HUMAN.choose(cands, {
    legalCount: pos.generateLegal().length,
    inCheck: pos.inCheck()
  });
  const spread = cands.length > 1 ? HUMAN.lineToCp(cands[0]) - HUMAN.lineToCp(cands[1]) : 999;
  renderCands(pick, cands, pos);
  const bestWhite = pos.turn === 'w' ? HUMAN.lineToCp(cands[0]) : -HUMAN.lineToCp(cands[0]);
  setEval(bestWhite, cands[0]);
  return { pick, cands, spread, elapsed: performance.now() - started };
}

async function engineTurn() {
  if (S.over || S.thinking || !S.engineReady) return;
  const pos = S.game.pos;
  if (pos.turn === S.humanColor) return;
  if (pos.generateLegal().length === 0) { checkEnd(); return; }
  const gen = S.gen;
  S.thinking = true;
  $('engineTag').textContent = 'engine: mikir…';
  setTurnText();
  try {
    let choice = null;

    if (S.cfg.book && S.book) {
      const b = S.book.next(S.game.history);
      if (b) {
        const m = pos.sanToMove(b.san);
        if (m) choice = { move: m, kind: 'book', label: b.name, spread: 999, elapsed: 0 };
      }
    }

    if (!choice && engine && engine.ready) {
      setStatus('engine menganalisis…');
      const a = await analysePosition(pos);
      if (gen !== S.gen) return;
      if (a.pick) {
        const m = pos.uciToMove(a.pick.uci);
        if (m) choice = {
          move: m, kind: a.pick.kind, loss: a.pick.loss || 0,
          spread: a.spread, elapsed: a.elapsed
        };
      }
    }
    if (!choice || gen !== S.gen) return;

    const think = HUMAN.thinkTime({
      spread: choice.spread,
      book: choice.kind === 'book',
      forced: pos.generateLegal().length === 1,
      inCheck: pos.inCheck(),
      legalCount: pos.generateLegal().length,
      clockMs: 600000
    });
    const wait = Math.max(140, think * S.cfg.speed - (choice.elapsed || 0));
    $('engineTag').textContent = 'engine: ' + choice.kind + (choice.label ? ' · ' + choice.label : '') +
      ' · ' + (wait / 1000).toFixed(1) + 's';
    setStatus(choice.kind === 'book'
      ? 'bukaan: ' + choice.label + ' → ' + pos.toSan(choice.move)
      : choice.kind + ' → ' + pos.toSan(choice.move) + (choice.loss ? ' (−' + Math.round(choice.loss) + ' cp)' : ''));
    await sleep(wait);
    if (gen !== S.gen) return;

    if (choice.kind !== 'book') {
      S.stats.moves++;
      S.stats.lossSum += choice.loss || 0;
      if (choice.kind === 'slip') S.stats.slips++;
      else if (choice.kind === 'human') S.stats.humanPicks++;
    } else {
      S.stats.book++;
    }
    applyMove(choice.move);
    if (S.over) { setStatus(S.overText); }
  } catch (e) {
    console.error('[HCE]', e);
    setStatus('engine error: ' + (e && e.message ? e.message : e));
  } finally {
    if (gen === S.gen) {
      S.thinking = false;
      $('engineTag').textContent = 'engine: idle';
      setTurnText();
      if (!S.over && S.game.pos.turn !== S.humanColor) setTimeout(engineTurn, 50);
    }
  }
}

/* ------------------------------------------------------------------ buttons */

function newGame(color) {
  S.gen++;
  S.humanColor = color;
  S.orientation = color;
  S.sanLog = [];
  S.selected = -1;
  S.lastMove = null;
  S.over = false;
  S.overText = '';
  S.promoOpen = false;
  S.thinking = false;
  S.stats = { moves: 0, lossSum: 0, slips: 0, book: 0, humanPicks: 0 };
  $('promo').classList.add('hidden');
  hideBanner();
  rebuild();
  S.game = new Game();
  render(); renderMoves(); updateStats();
  renderCands(null, [], S.game.pos);
  setEval(0, null);
  setStatus('game baru — kamu ' + (color === 'w' ? 'putih' : 'hitam'));
  if (color === 'b') setTimeout(engineTurn, 250);
}

function undoMove() {
  if (S.thinking || !S.sanLog.length) return;
  S.gen++;
  S.over = false;
  S.overText = '';
  hideBanner();
  S.selected = -1;
  S.lastMove = null;
  let guard = 0;
  do {
    S.sanLog.pop();
    rebuild();
    guard++;
  } while (S.sanLog.length && S.game.pos.turn !== S.humanColor && guard < 3);
  S.stats.moves = Math.max(0, S.stats.moves - 1);
  render(); renderMoves(); updateStats();
  if (S.game.pos.turn !== S.humanColor) setTimeout(engineTurn, 200);
  setTurnText();
}

function pgnText() {
  let out = '';
  for (let i = 0; i < S.sanLog.length; i += 2) {
    out += (i / 2 + 1) + '. ' + S.sanLog[i] + (S.sanLog[i + 1] ? ' ' + S.sanLog[i + 1] : '') + ' ';
  }
  return out.trim();
}

function copyText(txt, label) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(txt).then(
      () => setStatus(label + ' disalin'),
      () => setStatus('gagal menyalin')
    );
  } else {
    setStatus(label + ': ' + txt);
  }
}

function bindControls() {
  $('newWhite').onclick = () => newGame('w');
  $('newBlack').onclick = () => newGame('b');
  $('flip').onclick = () => { S.orientation = S.orientation === 'w' ? 'b' : 'w'; render(); };
  $('undo').onclick = undoMove;
  $('copyFen').onclick = () => copyText(S.game.pos.fen(), 'FEN');
  $('copyPgn').onclick = () => copyText(pgnText(), 'PGN');

  const bindRange = (id, key, parse, outId, fmt) => {
    const el = $(id);
    el.value = S.cfg[key];
    $(outId).textContent = fmt(S.cfg[key]);
    el.oninput = () => {
      const v = parse(el.value);
      S.cfg[key] = v;
      $(outId).textContent = fmt(v);
      if (id === 'slip') HUMAN.CFG.blunderRate = v / 100;
    };
  };
  bindRange('depth', 'depth', v => +v, 'depthOut', v => String(v));
  bindRange('multipv', 'multipv', v => +v, 'multipvOut', v => String(v));
  bindRange('slip', 'slip', v => +v, 'slipOut', v => (+v).toFixed(1));
  bindRange('speed', 'speed', v => +v, 'speedOut', v => (+v).toFixed(2));
  $('book').checked = S.cfg.book;
  $('book').onchange = e => { S.cfg.book = e.target.checked; };
}

/* --------------------------------------------------------------------- boot */

async function boot() {
  buildBoard();
  bindControls();
  render();
  S.book = new HUMAN.OpeningBook(Position, HUMAN.BOOK);
  if (S.book.dropped.length) console.warn('[HCE] dropped book lines', S.book.dropped);
  setStatus('memuat engine…');
  engine = new Engine();
  try {
    await engine.start(t => setStatus(t));
    S.engineReady = true;
    setStatus('siap · ' + engine.version + ' · book ' + S.book.lines.length + ' garis');
  } catch (e) {
    console.error(e);
    setStatus('engine gagal dimuat: ' + (e && e.message ? e.message : e) + ' (taruh stockfish.js di folder ini)');
  }
  newGame('w');
}

window.HCE_APP = { S, engine: () => engine, newGame, undoMove, analysePosition };
boot();
})();

# HCE — Human GM Engine untuk chess.com

Userscript Tampermonkey/Kiwi yang menjalankan Stockfish di browser, lalu **mengacak pilihan langkah seperti GM manusia** (bukan engine), dengan model waktu berpikir manusia dan opening book 34 garis.

```
chess-human/
├─ chess-human.user.js      ← ini yang di-install (header + core + humanizer + main)
├─ src/core.js              ← rules: movegen, SAN, FEN, make/unmake (perft-verified)
├─ src/humanizer.js         ← model pemilihan langkah + timing + opening book
├─ src/main.js              ← panel UI, DOM chess.com, engine worker
├─ web/                     ← versi website mandiri (index.html, style.css, app.js, core.js, humanizer.js)
└─ README.md
```

## 1. Install

1. Android: **Kiwi Browser** (atau Firefox + Tampermonkey). Pasang ekstensi **Tampermonkey**.
2. Tampermonkey → *Create a new script* → paste seluruh isi `chess-human.user.js` → Save.
3. Buka `https://www.chess.com/play/online` → mulai game → panel **HCE — human GM** muncul kanan atas → **Start**.

Engine di-fetch sekali dari `https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js` (asm.js, satu file, jalan di blob Worker). Kalau CSP chess.com blokir `fetch`, script otomatis lewat `GM_xmlhttpRequest`.

Mau engine lokal (lebih aman dari CSP): taruh `stockfish.js` di `/sdcard/stockfish.js`, terus di console set:
```js
localStorage.setItem('hce_cfg_v1', JSON.stringify({ engineUrl: 'file:///sdcard/stockfish.js' }))
```
(perlu izin file access di Tampermonkey; kalau tidak bisa, `GM_xmlhttpRequest` dengan `file://` biasanya jalan).

## 2. Cara kerja "manusia"-nya

### Pemilihan langkah (`humanizer.js → choose`)

Engine di-query `MultiPV 5` (5 kandidat teratas + skor cp masing-masing). Lalu:

| langkah | weight |
|---|---|
| loss 0 cp | `1.0` |
| loss 10 cp | `exp(-10/T)` ≈ 0.51 |
| loss 30 cp | ≈ 0.15 |
| loss > 35 cp | × 0.10 |
| loss > 80 cp | × 0.05 |
| loss > 150 cp | × 0.02 |

`T` (temperature) di-jitter 8–27 cp tiap langkah. Diambil sampel weighted-random. Efeknya: ~60% langkah = pilihan terbaik engine, ~28% = alternatif 5–15 cp (inaccuracy ringan yang di mata manusia kelihatan "wajar"), dan **1.2% langkah** berupa slip sengaja 35–120 cp (blunder manusia). Mate ≤ 2 selalu diambil.

Estimasi ACPL ≈ 7–10 cp → profil akurasi GM 2700–2800, bukan 100% engine. Di posisi kritis tetap ~3200 karena kandidat dengan loss besar diredam kuat.

### Model waktu (`thinkTime`)

Lognormal-ish, tergantung branch factor + spread kandidat:
- forced / cuma 1 langkah legal → 280–780 ms
- bukaan (book) → 220–850 ms (22% peluang "berpikir" 0.9–2.4 s)
- spread > 140 cp (cuma satu langkah bagus) → 0.45–1.5 s
- spread < 8 cp (posisi rumit) → 2.4–7 s
- jam < 60 s → × 0.55; jam < 20 s → × 0.30
- tiap langkah dikali jitter 0.72–1.38, ada 6% peluang pause ekstra 1.5–5 s
- ceiling `min(clock*0.18, 12 s)`

Waktu total = waktu berpikir target − waktu analisis engine (jadi tidak dobel).

### Opening book (34 garis)

Italian, Ruy Lopez, Scotch, Vienna, London, QGD, Catalan, English, Reti, Trompowsky, Open Sicilian, French Advance, Pirc, Modern, Caro-Kann, Najdorf, Dragon, Accelerated Dragon, French, Caro-Kann, Pirc, Open Game, Scandinavian, Alekhine, KID, Nimzo, Grünfeld, QGD, Slav, Benoni, Dutch, Semi-Slav, English, Reti. Semua garis divalidasi movegen saat load; yang tidak legal otomatis dibuang (sekarang 0 yang dibuang). Lawan deviasi → engine ambil alih, bukan langsug keluar jalur.

## 3. Knob di panel

| Kontrol | Default | Efek |
|---|---|---|
| Depth | 18 | kualitas engine. 20–22 kalau HP kuat, 14–16 kalau mau lebih "terbatas" |
| MultiPV | 5 | jumlah kandidat. 3 = lebih deterministik, 6–8 = lebih bervariasi |
| Slip % | 1.2 | peluang blunder manusiawi per langkah. 0.5 = GM hati-hati, 2.5 = lebih manusia |
| Book | on | variasi bukaan |
| Color | auto | auto = ikut orientasi papan (chess.com flip papan ke warna kita) |

## 4. Yang bisa dideteksi chess.com, dan yang sudah ditangani

| Sinyal | Status |
|---|---|
| Akurasi 100% / ACPL ~0 | ditangani — ACPL ~7–10, ada inaccuracy + slip |
| Waktu konstan tiap langkah | ditangani — jitter, korelasi dengan kompleksitas, clock pressure, pause acak |
| Selalu langkah terbaik engine | ditangani — 40%-an langkah bukan #1, tapi tetap dalam 15 cp |
| Bukaan monoton satu jalur | ditangani — 34 garis, pilih acak, continuity per game |
| Klip koordinat identik tiap klik | ditangani — jitter ±1.5 px per klik |
| Urutan event mouse | ditangani — pointermove → pointerdown → mousedown → pointerup → mouseup → click, dengan jeda 25–65 ms |
| `isTrusted === false` pada event sintetis | **TIDAK ditangani** di user-level; hanya tap asli (ADB/root) yang `isTrusted=true` |
| Move list berubah tanpa input manusia (WebSocket) | tidak terlihat — kita klik DOM, bukan kirim move ke server |
| Deteksi kecepatan respons setelah tab fokus | sebagian — ada settle delay 480 ms + timing model |

Catatan: chess.com menghitung santai/agresifnya fair-play dari statistik akun jangka panjang (akurasi, win streak, rating jump). Engine ini hanya mengurus permainan, bukan akun. Beli/klaim akun apa adanya, jangan pakai akun utama kalau butuh aman.

## 4b. Versi website (web app)

`web/` adalah versi web mandiri — bukan userscript, bukan chess.com: papan sendiri, engine sendiri.

```
web/
├─ index.html
├─ style.css
├─ app.js
├─ core.js        (sama dengan src/core.js)
└─ humanizer.js   (sama dengan src/humanizer.js)
```

Jalanin:
```bash
cd web && python3 -m http.server 8080   # atau letakkan di folder web statis mana pun
# buka http://localhost:8080
```
Bisa juga langsung buka `index.html`; kalau browser blokir Worker dari `file://`, pakai server di atas.

Yang ada di web app:
- papan interaktif (klik asal → klik tujuan, promo picker, highlight langkah terakhir, cek)
- engine main sebagai putih/hitam dengan humanizer + timing yang sama
- panel kandidat: 6 langkah teratas + cp + loss, langkah terpilih di-highlight
- eval bar, riwayat langkah, statistik (langkah, ACPL, slip, book)
- slider Depth / MultiPV / Slip% / Speed, toggle opening book
- Undo, flip papan, copy FEN, copy PGN
- engine load: `./stockfish.js` lokal kalau ada (taruh di folder `web/`), else jsDelivr CDN

Cara ganti engine lokal (offline):
```bash
curl -L -o web/stockfish.js https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js
```

## 5. Troubleshooting

- **Panel tidak muncul** → URL harus `https://www.chess.com/*`, reload setelah simpan script.
- **`start failed: engine fetch blocked (CSP)`** → pakai `GM_xmlhttpRequest` (sudah di-grant) atau engine lokal via `file://`.
- **`move list parse x/y — waiting`** → chess.com ganti markup; cek di console: `HCE.readMoveList()` dan `HCE.getBoard()`.
- **Board / DOM mismatch** → piece class harus `square-<file><rank>` + `w?`/`b?` piece; kalau berbeda, `readBoardDom()` di main.js bagian regex `square-([1-8])([1-8])` dan `([wb])([pnbrqk])` yang diubah.
- **Klik tidak terdaftar** → cek `HCE.getBoard().getBoundingClientRect()`; kadang board punya padding, ganti `size = rect.width/8` ke ukuran inner board. Script sudah retry sekali otomatis.
- **Promosi tidak jalan** → selector promosi di `clickPromotion()`; chess.com ganti class di beberapa mode (antichess / 4-player tidak didukung).

## 6. Self-test cepat (opsional, di console chess.com)

```js
// cek rules core
new __HCE.Position().perft(3)        // harus 8902
// cek book ke-load
new __HUMAN.OpeningBook(__HCE.Position, __HUMAN.BOOK).lines.length   // harus 34
```

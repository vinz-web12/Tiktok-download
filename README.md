# HCE — Human GM Chess (web)

Web app papan catur dengan engine Stockfish yang langkahnya di-humanize: akurasi/ACPL ala GM, waktu berpikir manusia, opening book 34 garis.

Static site murni — tidak ada build step, tidak ada dependency.

```
index.html     halaman
style.css      tema
app.js         papan, game flow, engine bridge, UI
core.js        rules: movegen, SAN, FEN, make/unmake
humanizer.js   pemilihan langkah + timing + opening book
vercel.json    config statis
```

## Jalankan lokal

```bash
python3 -m http.server 8080     # atau: npx serve .
# buka http://localhost:8080
```

Engine (Stockfish.js) di-fetch dari jsDelivr saat halaman dibuka:
`https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js`

Kalau mau offline / tidak tergantung CDN, taruh `stockfish.js` di folder yang sama dengan `index.html` — script mengecek `./stockfish.js` dulu sebelum CDN.

```bash
curl -L -o stockfish.js https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js
```

## Deploy ke Vercel (dari GitHub)

1. Buat repo baru di GitHub, upload semua file di folder ini ke root repo (`index.html` harus di root).
2. Vercel → **Add New → Project** → import repo tadi.
3. Framework Preset: **Other**. Build Command: kosong. Output Directory: kosong (default root). → **Deploy**.
4. Selesai — tiap `git push` ke branch utama auto-deploy.

Tanpa Vercel juga bisa: GitHub Pages (Settings → Pages → branch utama → root), Netlify drop, Cloudflare Pages — semuanya jalan karena murni statis.

## Fitur

- Papan interaktif: klik asal → klik tujuan, promo picker, highlight langkah terakhir, raja merah saat skak.
- Main Putih / Hitam melawan engine; engine balas otomatis.
- Panel kandidat: 6 langkah teratas + eval + loss (cp), yang dipilih ditandai `▶`.
- Eval bar, riwayat langkah, statistik: langkah, ACPL, slip, book.
- Slider Depth 10–24, MultiPV 2–8, Slip % 0–5, Speed 0.25–2×, toggle book.
- Undo, flip papan, copy FEN, copy PGN.

## Cara humanize-nya

- MultiPV 5 → bobot `exp(-cpLoss / T)` dengan T di-jitter 8–27 cp. Loss > 35 cp diredam ×0.10, > 80 ×0.05, > 150 ×0.02. Slip 1.2% (35–120 cp) sengaja. Mate ≤ 2 selalu diambil.
- Simulasi 20.000 draw: posisi normal rata-rata loss 7,25 cp, 60% langkah = pilihan #1, 1,3% langkah loss ≥ 50 cp. Posisi tajam 1,18 cp.
- Timing: forced 0.28–0.78 s; book 0.22–0.85 s (22% peluang 0.9–2.4 s); spread >140 cp 0.45–1.5 s; spread <8 cp 2.4–7 s; jitter 0.72–1.38; 6% pause ekstra 1.5–5 s.
- Book 34 garis (Italian, Ruy Lopez, Scotch, Vienna, London, QGD, Catalan, English, Reti, Najdorf, Dragon, KID, Nimzo, Grünfeld, Slav, Benoni, Dutch, Scandinavian, …), semua divalidasi movegen — 0 illegal.

## Self-test di console browser

```js
new __HCE.Position().perft(3)                                      // 8902
new __HUMAN.OpeningBook(__HCE.Position, __HUMAN.BOOK).lines.length // 34
```

## Catatan

- Butuh browser dengan Worker + PointerEvent (Chrome/Edge/Firefox/Safari modern, desktop atau Android).
- Vercel HTTPS → fetch CDN + blob Worker aman, tidak ada masalah CSP.
- Engine jalan single-thread (asm.js), jadi depth 18–20 sudah cukup berat; turunkan depth kalau HP lambat.

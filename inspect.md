# Inspect WebApp — Dapetin initData & Endpoint

Goal: dapetin 2 hal biar script jalan:
1. **`initData`** — string auth Telegram yang ditandatangani bot token (Telegram WebApp kasih ini)
2. **Endpoint + body** — request yang dikirim WebApp pas claim/mine

## Cara 1 — Desktop Chrome (paling gampang)

1. Buka **Chrome di laptop/PC** (bukan HP).
2. Install extension **"Telegram Web K"** atau langsung:
   - Buka https://web.telegram.org/k (atau /a untuk versi lama)
   - Login扫码 QR pake HP
3. Cari bot **@Gramnetwork_bot**, klik tombol **"Launch"** atau **"Open App"**.
4. WebApp kebuka di dalam iframe.
5. **Klik kanan di halaman WebApp → Inspect** (atau `Ctrl+Shift+I`).
6. Pindah ke tab **Network** → centang **"Preserve log"**.
7. **Filter** "XHR/Fetch" aja.
8. **Trigger aksi** di WebApp (klik "Mine", "Claim", "Start", dll).
9. Perhatiin request yang muncul. Cari yang:
   - **Status 200**
   - **Method** POST/PUT (atau GET)
   - **Path** mengandung `/mine`, `/claim`, `/task`, `/tap`, `/start`, dsb
   - **Request Headers** ada `X-Telegram-Init-Data` atau `initData`
   - **Request Payload** (body) JSON yang bisa lo copy

10. **Copy:**
    - **URL lengkap** (mis. `https://api.gram.network/v1/mine/claim`) → pecah jadi:
      - `api_base`: `https://api.gram.network/v1`
      - `claim_endpoint`: `/mine/claim`
    - **Header `X-Telegram-Init-Data`** (full string, panjang) → masuk `accounts.json` field `initData`
    - **Body JSON** → masuk `config.js` field `claim_body_template`

## Cara 2 — Chrome Android + Remote Debug (kalo ga ada PC)

1. HP Android: buka Chrome → Settings → About Chrome → tap "Build number" 7x (aktifkan Developer options).
2. Settings → Developer options → **USB debugging** ON.
3. Sambung HP ke PC/laptop via USB.
4. Di HP: buka Chrome → kunjungi URL yang muncul pas lo klik WebApp.
5. Di PC: Chrome desktop → `chrome://inspect/#devices` → WebApp muncul → klik **Inspect**.
6. Lanjut ke step 6 Cara 1 di atas.

## Cara 3 — Termux + Chromium (headless-ish, ribet)

Pakai Chromium-for-Termux + remote debug port, scan network. Tapi ini paling ribet dan sering ga render Telegram WebApp dengan bener karena butuh DOM kompleks. Skip dulu.

---

## Yang Harus Lo Paste ke Gue

Setelah inspect, share ke gue:
```
1. URL endpoint: ...
2. Method: POST/GET/...
3. Body contoh: { ... }
4. initData (sample, boleh sensor sebagian): query_id=...&user=...&hash=...
5. Response contoh: { "success": true, "balance": ... }
```

Ntar gue:
- Fix `config.js` & `accounts.json` sesuai data lo
- Tambahin logic parse response (cek sukses/gagal, hitung reward, dll)
- Tambahin retry strategy khusus kalau endpoint-nya rate-limited

## Catatan

- `initData` expire **±24 jam** (server Telegram kasih `auth_date` di dalam hash). Kalau dapet `401`/`403`, ulangi inspect.
- Jangan share `initData` ke orang lain — itu = login token ke akun Telegram lo di bot ini.
- Kalau WebApp lo pakai **cloudflare** atau anti-bot JS challenge, harus bypass dulu sebelum script pure HTTP bisa jalan.

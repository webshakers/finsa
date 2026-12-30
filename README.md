# Finsa

Aplikasi untuk merekam khotbah, memilah bagian ibadah, membuat rangkuman berbasis bukti waktu, dan membagikannya ke WhatsApp.

## Menjalankan lokal

1. Salin `.env.example` menjadi `.env`.
2. Jalankan `npm install`.
3. Jalankan `npm run dev`.
4. Buka `http://localhost:5173`.

Node.js 22 atau lebih baru direkomendasikan.

FFmpeg harus tersedia di `PATH`. Setelah aplikasi berjalan, buka `http://localhost:5173`.

## Struktur

- `apps/web`: Vite + React, perekam dan dashboard.
- `apps/api`: Fastify API.
- `packages/contracts`: kontrak Zod bersama antara frontend dan backend.

Untuk pengembangan lokal, job disimpan sebagai JSON atomik dan audio disimpan di filesystem. Deployment multi-instance nantinya menggunakan PostgreSQL, object storage, dan worker queue.

## Mode AI

- `AI_PROVIDER=gemini` menggunakan Gemini sungguhan dan memerlukan `GEMINI_API_KEY`.
- `AI_PROVIDER=mock` hanya untuk pengembangan dan smoke test alur UI tanpa biaya API.

Job dan hasil disimpan secara atomik di direktori `data/`. Audio asli otomatis dihapus setelah pemrosesan berhasil kecuali `RETAIN_ORIGINAL_AUDIO=true`; audio yang gagal diproses dipertahankan agar dapat dipulihkan.

## Menjalankan di Staging / Production (tanpa Docker)

Server API sekaligus melayani hasil build frontend (`apps/web/dist`) dalam satu proses Node.js.

Siapkan `.env` (wajib mengisi `GEMINI_API_KEY` dan `SESSION_SECRET` minimal 32 karakter):

```env
NODE_ENV=production
PORT=3100
WEB_ORIGIN=https://domain-anda.com
TRUST_PROXY=true
GEMINI_API_KEY=api-key-anda
SESSION_SECRET=ganti-dengan-random-string-minimal-32-karakter
```

Kemudian build dan jalankan:

```bash
npm install
npm run build
NODE_ENV=production npm start
```

Aplikasi berjalan di port `3100` (atau nilai `PORT` di `.env`). Untuk deployment internet, letakkan reverse proxy TLS (seperti Nginx, Caddy, atau Cloudflare) di depan port tersebut.

## Keamanan, privasi, dan aturan pemakaian

- **Tanpa login & tanpa database**: Jika `ADMIN_PASSWORD` dikosongkan, pengguna langsung memakai aplikasi tanpa login. Setiap browser otomatis mendapat cookie sesi anonim (`firman_client`, HttpOnly & ditandatangani `SESSION_SECRET`) sehingga rekaman satu pengguna tidak bisa dilihat atau dihapus pengguna lain.
- **Mode admin opsional**: Isi `ADMIN_PASSWORD` untuk mengaktifkan login ruang kerja; `SESSION_SECRET` minimal 32 karakter wajib diisi di production.
- **Fair-use & proteksi kuota AI**:
  - `GEMINI_FALLBACK_MODELS` otomatis mengalihkan ke model cadangan (`gemini-3.5-flash-lite`, `gemini-4-hydrogen`) jika model utama terkena batas kuota `429` atau lonjakan `503`.
  - `MIN_GEMINI_INTERVAL_MS` memberi jeda antar panggilan AI agar kuota RPM terjaga.
  - `MAX_ACTIVE_JOBS_PER_USER`, `MAX_UPLOADS_PER_HOUR`, `MAX_QUEUED_JOBS`, dan rate limit per IP mencegah satu pengguna menghabiskan antrean.
- **Validasi upload & retensi singkat**:
  - Upload dibatasi oleh `MAX_UPLOAD_MB`, header magic bytes divalidasi sebagai audio asli, dan file terpotong ditolak.
  - Audio asli dihapus otomatis setelah selesai kecuali `RETAIN_ORIGINAL_AUDIO=true`. Job lama dibersihkan otomatis sesuai `JOB_TTL_HOURS` (default 24 jam).
- Jangan menjalankan `AI_PROVIDER=mock` untuk rekaman nyata.

## Telemetri Webstring (`webstring-agent-sdk`)

Server API terintegrasi dengan `webstring-agent-sdk` (`v1.0.0`) untuk mengirim heartbeat sistem, status antrean pemrosesan, dan laporan insiden (`JOB_PROCESSING_FAILED`, `SERVER_ERROR`, `ORPHANED_JOB_FAILED`, `JOB_CLEANUP_FAILED`) ke server Webstring.

Konfigurasi di `.env` (opsional — jika `WEBSTRING_URL` atau `WEBSTRING_AGENT_KEY` dikosongkan, agen nonaktif otomatis):

```env
WEBSTRING_URL=https://webstring.domain-anda.com
WEBSTRING_AGENT_KEY=agent-key-anda
WEBSTRING_NODE_ID=finsa-prod
WEBSTRING_NODE_NAME=Finsa API
WEBSTRING_HEARTBEAT_INTERVAL_MS=20000
```

## WhatsApp

Ringkasan diformat agar langsung rapi saat di-paste ke WhatsApp (baris baru, *tebal*, dan bullet `-`). Anda dapat menyalin teks melalui tombol **Salin teks**, atau menggunakan tombol **Bagikan ke WhatsApp** untuk membuka tautan `https://wa.me/?text=...` dengan teks rangkuman terisi otomatis.

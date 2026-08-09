# Firman Ringkas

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

## Menjalankan dengan Docker

Siapkan `.env` dan isi minimal:

```env
ADMIN_PASSWORD=ganti-dengan-password-kuat
SESSION_SECRET=ganti-dengan-random-string-minimal-32-karakter
GEMINI_API_KEY=api-key-anda
WEB_ORIGIN=http://localhost:8080
```

Kemudian jalankan:

```bash
docker compose up --build -d
```

Aplikasi tersedia di `http://localhost:8080`. Volume `firman_data` menyimpan job dan hasil ketika container diperbarui. Untuk deployment internet, letakkan reverse proxy TLS di depan port tersebut dan ubah `WEB_ORIGIN` ke origin HTTPS yang sebenarnya.

## Keamanan dan privasi

- Isi `ADMIN_PASSWORD` untuk mengaktifkan login ruang kerja; produksi mewajibkan `SESSION_SECRET` minimal 32 karakter.
- Cookie sesi bersifat HTTP-only, SameSite strict, dan secure pada production.
- API memakai rate limiting dan security headers.
- Upload dibatasi oleh `MAX_UPLOAD_MB`, divalidasi sebagai audio, dan file terpotong ditolak.
- Audio asli dihapus setelah berhasil kecuali retensi diaktifkan. Pada kegagalan, audio tetap tersedia untuk retry atau penghapusan manual.
- Jangan menjalankan `AI_PROVIDER=mock` untuk rekaman nyata.

## WhatsApp

Tombol **Bagikan ke grup WhatsApp** memakai share sheet perangkat sehingga pengguna dapat memilih grup biasa. Pengiriman otomatis memakai WhatsApp Cloud API dan hanya diizinkan setelah rangkuman disetujui. Isi `WHATSAPP_ACCESS_TOKEN` dan `WHATSAPP_PHONE_NUMBER_ID` untuk mengaktifkannya. Ketersediaan pengiriman ke grup melalui API resmi bergantung pada eligibility akun Meta; gunakan share sheet bila grup tidak didukung.

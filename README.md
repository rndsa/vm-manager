# VM Manager

[![Node.js](https://img.shields.io/badge/node-20+-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Express](https://img.shields.io/badge/express-5.x-000000?style=flat-square&logo=express&logoColor=white)](https://expressjs.com)
[![SQLite](https://img.shields.io/badge/database-SQLite_WAL-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://sqlite.org)
[![Cloudflare Workers](https://img.shields.io/badge/edge-Cloudflare_Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)
[![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)
[![Author](https://img.shields.io/badge/author-ren_(%40rskl411__)-ff70a6?style=flat-square)](https://instagram.com/rskl411_)

Self-hosted multi-provider cloud VM & microVM control plane unifying [boxd.sh](https://boxd.sh), [The Vibe Hosting](https://thevibehosting.com), [smol machines](https://smolmachines.com), [Prized](https://prized.ai), [Daytona](https://app.daytona.io), [Freestyle](https://admin.freestyle.sh), [InstaBox](https://instabox.cloud), [Oblien](https://oblien.com), [GitHub Codespaces](https://github.com/features/codespaces), and Free VPS ([Hax.co.id](https://hax.co.id) & [Woiden.id](https://woiden.id)). Consolidates cross-provider VM provisioning, lifecycle power orchestration (`start`, `stop`, `pause`, `wake`, `delete`), SSH credential extraction, AES-256-GCM encrypted API key vault, External API v1 with HMAC-SHA256 anti-replay, and dual SQLite IP Whitelist firewalls behind a zero-framework responsive interface.

---

## Web Preview

### Overview Console (Light Mode)
![VM Manager Light Dashboard](assets/preview-dashboard.png)

### Unified Multi-Provider Machines Grid (Dark Mode)
![VM Manager Dark Dashboard](assets/preview-dashboard-dark.png)

### Security Center & IP Whitelist Firewall
![VM Manager Security Center](assets/preview-security-center.png)

---

## Untuk Apa Project Ini Berjalan?

Mengelola banyak akun dan instance VM lintas provider cloud secara terpisah lewat dashboard masing-masing atau CLI menimbulkan hambatan operasional harian:

* **Fragmentasi Multi-Provider & Multi-Akun**: Berpindah-pindah antar dashboard dan API key untuk mengecek sisa kredit, membuat VM baru, menyalin akses SSH, atau menghidupkan/mematikan instance di provider berbeda sangat memakan waktu.
* **Risiko Akses & Penghapusan Tidak Sengaja**: Konsol manajemen infrastruktur yang terekspos ke internet publik rentan terhadap brute-force, probing API unauthenticated, atau salah klik hapus instance produksi.
* **Otomasi Lintas Provider yang Tidak Seragam**: Setiap provider memiliki skema autentikasi, format payload pembuatan VM, dan endpoint kontrol daya yang berbeda-beda.

**VM Manager** menyelesaikan masalah tersebut dengan arsitektur self-hosted yang ringan dan terkontrol penuh:

* **Deploy & Kelola VM Lintas Provider dalam Satu Alur**: Modal **Deploy VM** (`+ Deploy VM`), **Tambah Akun** (`+ Tambah Akun`), tab **Overview**, **Machines**, **Accounts**, dan **Providers** bekerja menyatu untuk seluruh provider yang terhubung — beda provider tetap bisa membuat dan mengontrol VM langsung dari satu tempat.
* **Vault Kredensial Terenkripsi AES-256-GCM**: Seluruh API key dan token provider disimpan lokal di SQLite mode WAL dengan enkripsi `AES-256-GCM` berbasis kunci turunan `SESSION_SECRET` / `ACCESS_PIN` (`scrypt`).
* **Defense-in-Depth Security Gate & External API v1**: Request dashboard tanpa cookie HMAC-SHA256 atau Master Key ditolak dengan status HTTP 401, sementara `/api/v1/*` menyediakan antarmuka REST terpadu lintas provider dengan Bearer key ber-scope (`vm:read/create/control/exec/delete`), tanda tangan HMAC-SHA256 + nonce anti-replay, idempotency cache, dan firewall IP khusus API.
* **Dynamic IP Whitelist Firewall**: Membatasi akses dashboard hanya ke IP terdaftar (HTTP 403 untuk IP asing) dengan fitur self-allow dan pemulihan darurat via Master Key saat IP perangkat berpindah.

---

## Kelebihan & Kekurangan

| Kategori | Kelebihan (Pros) | Kekurangan (Cons) |
|---|---|---|
| **Arsitektur & Storage** | **Self-Hosted & Local-First**: API key terenkripsi (`AES-256-GCM`), audit trail, dan daftar allowed IP disimpan lokal di SQLite mode WAL tanpa ketergantungan database cloud eksternal. | **Single-Node State**: Penyimpanan SQLite bersifat lokal pada satu VPS; belum mendukung replikasi multi-region database secara otomatis. |
| **Orkestrasi Multi-Provider** | **Adapter Lintas Provider Terpadu**: Satu modal **Deploy VM** dan satu endpoint `POST /api/v1/vms` dapat membuat serta mengontrol VM baik di akun Boxd maupun provider eksternal (`pv:<id>`). | **Kebijakan Kuota Upstream**: Batas spesifikasi RAM/vCPU, ketersediaan stok, dan aturan auto-sleep tetap mengikuti kebijakan free/paid tier masing-masing provider upstream. |
| **Keamanan Akses** | **Defense-in-Depth Berlapis**: Menggabungkan Dual IP Whitelist (Dashboard & External API), HMAC-SHA256 cookie 30 hari, brute-force lockout, rate limiter per endpoint, dan OWASP security headers. | **Emergency Key Hygiene**: Tautan pemulihan berbasis query key harus dijaga kerahasiaannya walaupun otomatis dihapus dari address bar browser via `history.replaceState`. |
| **Performa & UI** | **Zero-Framework Frontend**: HTML5, CSS3, dan Vanilla JS murni menghasilkan waktu muat instan dengan dukungan Light/Dark mode serta layout responsif desktop & mobile. | **Render State Client-Side**: Mengandalkan fetch REST API berkala ke backend VPS untuk pembaruan status dan metrik real-time. |

---

## Technical Architecture

```
                      ┌───────────────────────────────────────┐
                      │       Client Browser / Mobile UI      │
                      │   (Vanilla JS + Light/Dark Neo-UI)    │
                      └───────────────────┬───────────────────┘
                                          │ HTTPS + WSS (custom-domain.example.com)
                                          ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Cloudflare Worker Edge Gateway (worker/src/worker.js)                   │
│  ├─ Host Rewrite       : Bypass routing loop & forward WebSocket        │
│  └─ Real IP Forwarding : Inject CF-Connecting-IP / X-Real-IP headers    │
└─────────────────────────────────────────┬───────────────────────────────┘
                                          │ Encrypted Tunnel / Origin :7070
                                          ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ VM Manager Server (server.js - Express 5)                               │
│  ├─ Defense-in-Depth   : OWASP headers, per-route rate limit, 2-step del│
│  ├─ Dual IP Firewall   : SQLite allowed_ips (UI) + api_v1_allowed_ips   │
│  ├─ Session & API Auth : HMAC-SHA256 HttpOnly cookie + Scoped API v1    │
│  ├─ Encrypted Vault    : SQLite WAL + AES-256-GCM provider credentials  │
│  └─ Unified Adapters   : @boxd-sh/sdk + providerAdapters.js + FreeVPS   │
└───────┬─────────────────────────────────┬───────────────────────────────┘
        │ gRPC over TLS (:9443)           │ HTTPS REST Adapters
        ▼                                 ▼
┌───────────────────────────────┐ ┌───────────────────────────────────────┐
│ Boxd.sh Cloud MicroVMs        │ │ Multi-Cloud VM Providers              │
│ (FRA / NYC / SFO / LON / AMS) │ │ Vibe · smol · Prized · Daytona ·      │
│                               │ │ Freestyle · InstaBox · Oblien ·       │
│                               │ │ Codespaces · Free VPS (Hax / Woiden)  │
└───────────────────────────────┘ └───────────────────────────────────────┘
```

---

## Kelebihan & Keunggulan

* **Unified Multi-Provider Provisioning**: Modal **Deploy VM** menyesuaikan form secara dinamis berdasarkan provider target yang dipilih (pilihan region/size/password untuk Boxd, atau spesifikasi ukuran/opsi `neverSleep`/`repo`/kapabilitas free tier untuk provider eksternal).
* **Zero-Leak Security Gate**: Endpoint API sensitif otomatis menolak request tanpa autentikasi (`401 Unauthorized`). Mendukung login cepat via parameter `?key=your_access_pin` yang langsung membersihkan riwayat URL browser agar aman dari shoulder surfing.
* **IP Whitelist Firewall dengan Anti-Lockout**: Panel Pusat Keamanan menyediakan saklar ON/OFF firewall IP tanpa restart server, tombol 1-klik untuk mengizinkan IP perangkat saat ini, serta mekanisme auto-register IP baru apabila diakses menggunakan Master Key yang sah.
* **Two-Step Destructive Safety & Direct SSH Extraction**: Penghapusan VM dilindungi konfirmasi dua langkah, sementara ekstraksi akses SSH (perintah `ssh -p ...`, token, atau ephemeral key) tersedia langsung dari kartu VM di tab **Machines** maupun **Providers**.

---

## Kekurangan & Batasan Sistem

* **Runtime Node.js v20+ & Native SQLite**: Backend memerlukan runtime Node.js v20+ dan modul native `better-sqlite3` untuk performa transaksi WAL dan penyimpanan kredensial terenkripsi.
* **Rotasi URL Quick Tunnel**: Jika menggunakan `trycloudflare.com` quick tunnel tanpa named tunnel atau direct origin IP, nilai `BACKEND_HOST` pada Cloudflare Worker perlu diperbarui setiap kali quick tunnel di-restart.
* **Variasi Kapabilitas Provider**: Tidak semua provider upstream mendukung pembuatan VM baru via REST API dengan kredit gratis tanpa metode pembayaran (misalnya akun baru yang belum menyelesaikan aktivasi billing di upstream tetap dapat dimonitor dan dikontrol, namun pembuatan VM mengikuti status kuota akun tersebut).

---

## Cara Pakai & Panduan Instalasi

### 1. Prasyarat Sistem
* Node.js v20+ dan npm
* Minimal satu API key provider VM yang didukung (`Boxd`, `The Vibe Hosting`, `smol machines`, `Prized`, `Daytona`, `Freestyle`, `InstaBox`, `Oblien`, atau `GitHub Codespaces`)
* Opsional: Akun Cloudflare & Wrangler CLI untuk edge gateway

### 2. Setup Backend Console
```bash
# Clone repository
git clone https://github.com/rndsa/vm-manager.git
cd vm-manager

# Install dependensi
npm install

# Salin dan isi konfigurasi environment
cp .env.example .env
```

### 3. Konfigurasi Environment (`.env`)

| Variabel | Deskripsi | Wajib? | Default |
|---|---|---|---|
| `PORT` | Port HTTP backend server | Opsional | `7070` |
| `ACCESS_PIN` | Master PIN login konsol dan URL `?key=` | Ya | `change-me-pin-2026` |
| `SESSION_SECRET` | Secret key signing HMAC-SHA256 cookie & enkripsi vault | Ya | Random ephemeral hex |
| `VPS_HOST_IP` | IP VPS yang otomatis di-seed ke whitelist | Opsional | Kosong |

### 4. Menjalankan Aplikasi
```bash
# Jalankan backend server
npm start

# Akses lokal di browser
# http://127.0.0.1:7070
```

### 5. Deploy Cloudflare Worker Edge Gateway (Opsional)
1. Masuk ke folder worker dan salin template konfigurasi:
   ```bash
   cd worker
   cp wrangler.toml.example wrangler.toml
   ```
2. Isi `account_id`, custom domain route (misalnya `console.example.com/*`), dan variabel `BACKEND_HOST` di `wrangler.toml` menuju domain tunnel atau origin HTTPS backend Anda.
3. Login dan deploy ke Cloudflare Edge:
   ```bash
   npx wrangler login
   npx wrangler deploy
   ```

---

## Penggunaan via API & CLI

### 1. Session API (Dashboard / Internal)
```bash
# Autentikasi menggunakan Master Key & simpan cookie session
curl -s -c cookies.txt "http://127.0.0.1:7070/api/auth/status?key=your_access_pin"

# Ambil daftar seluruh VM Boxd & katalog provider eksternal
curl -s -b cookies.txt "http://127.0.0.1:7070/api/machines?accountId=all"
curl -s -b cookies.txt "http://127.0.0.1:7070/api/providers"
```

### 2. External API v1 (Multi-Provider Automation)
Buat API key dengan scope `vm:read`, `vm:create`, `vm:control`, `vm:exec`, atau `vm:delete` di tab **API**, lalu panggil endpoint terpadu `/api/v1/*`:

```bash
# 1. List seluruh akun provider eksternal yang terhubung
curl -s -H "Authorization: Bearer bxd_live_YOUR_KEY" \
  "http://127.0.0.1:7070/api/v1/providers"

# 2. Deploy VM baru di akun Boxd ATAU akun provider eksternal (pv:<id>) lewat satu endpoint
curl -s -X POST "http://127.0.0.1:7070/api/v1/vms" \
  -H "Authorization: Bearer bxd_live_YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "accountId": "pv:2",
    "name": "worker-node-01",
    "size": "auto",
    "neverSleep": false
  }'

# 3. Kontrol power / ambil akses SSH VM pada provider eksternal
curl -s -X POST "http://127.0.0.1:7070/api/v1/providers/2/vms/srv_example/start" \
  -H "Authorization: Bearer bxd_live_YOUR_KEY"
```

---

## Production Deployment (PM2 & systemd)

### Menggunakan PM2
```bash
pm2 start server.js --name vm-manager
pm2 save
```

### Menggunakan systemd
```ini
[Unit]
Description=VM Manager Multi-Provider Console
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/vm-manager
ExecStart=/usr/bin/node server.js
Restart=always
EnvironmentFile=/root/vm-manager/.env

[Install]
WantedBy=multi-user.target
```

---

## Verification & Tests

Jalankan suite smoke test (menguji modul HMAC auth, masker API key SQLite, proteksi `401 Unauthorized`, validasi PIN, dan serving SPA):

```bash
npm test
```

---

## License & Author

* **License**: [MIT](LICENSE) — Copyright (c) 2026 ren
* **Author**: [ren](https://instagram.com/rskl411_) • GitHub: [@rndsa](https://github.com/rndsa)

# Panduan Setup Local Server StreamFlow + Cloudflare Tunnel di PC Lain (Windows)

Dokumen ini berisi panduan lengkap untuk menjalankan server lokal **StreamFlow** di PC/Laptop Windows lain dan membuatnya bisa diakses secara online (HTTPS) menggunakan **Cloudflare Tunnel (`cloudflared`)** tanpa perlu setting port forwarding router atau IP Publik.

---

## Catatan Penting Sebelum Memulai (Pilih Skenario)

1. **Jika PC Lama & PC Baru Ingin Jalan Bersamaan:**
   * **Wajib membuat Tunnel baru & Subdomain baru** (contoh: `pc2.domainanda.com`).
   * Jangan memasang 1 Token Tunnel yang sama di 2 PC secara bersamaan jika masing-masing PC memakai database SQLite lokal sendiri, karena traffic dari Cloudflare akan terbagi acak antara PC 1 dan PC 2.
2. **Jika Ingin Pindah Total ke PC Baru (Pakai Domain yang Sama):**
   * Matikan service **Cloudflared** di PC lama terlebih dahulu: buka `Services` di Windows ➔ cari **Cloudflared** ➔ klik **Stop** ➔ ubah Startup type ke **Disabled** (atau uninstall service).
   * Setelah itu baru jalankan token tunnel yang sama di PC baru.

---

## TAHAP 1: Persiapan & Instalasi StreamFlow di PC Baru

1. **Install Software Pendukung**
   * Install **Node.js** (disarankan versi LTS 18/20): https://nodejs.org/
   * Install **Git for Windows**: https://git-scm.com/download/win

2. **Download / Clone Repository StreamFlow**
   Buka **Command Prompt** atau **PowerShell**, masuk ke drive tujuan (misalnya `D:\` atau `F:\`), lalu jalankan:
   ```powershell
   git clone https://github.com/Andara2025/streamflowcustom.git
   cd streamflowcustom
   ```
   *(Jika folder sudah ada dan hanya ingin update versi terbaru, masuk ke folder lalu jalankan `git pull origin master`).*

3. **Install Dependensi & Siapkan Konfigurasi `.env`**
   ```powershell
   npm install
   copy .env.example .env
   npm run generate-secret
   ```
   Buka file `.env` menggunakan Notepad/VS Code dan pastikan port yang digunakan sesuai (default adalah `7575`):
   ```env
   PORT=7575
   ```
   *(Jika ingin membawa data user/video dari PC lama, salin juga file `database.sqlite`, `.env`, dan folder `public/uploads` dari PC lama ke PC baru).*

4. **Jalankan Server Lokal**
   ```powershell
   npm start
   ```
   Pastikan muncul pesan server berjalan dan saat Anda buka `http://localhost:7575` di browser PC baru, halaman StreamFlow sudah muncul normal.

   *(Opsional — agar aplikasi tetap berjalan di background / auto-start saat Windows menyala, Anda bisa menjalankan via PM2 atau membuat file `.bat` yang dijalankan lewat Windows Task Scheduler / Startup).*

---

## TAHAP 2: Instalasi Cloudflare Tunnel (`cloudflared`) di PC Baru

1. **Buat Tunnel di Cloudflare Zero Trust**
   * Buka dashboard Cloudflare Zero Trust: https://one.dash.cloudflare.com
   * Masuk ke menu **Networks** ➔ **Tunnels**.
   * Klik **Create a tunnel** ➔ pilih **Cloudflared** ➔ beri nama tunnel (misal: `streamflow-pc2`) ➔ klik **Save tunnel**.
   *(Jika Anda pindah total dari PC lama dan memakai tunnel lama, cukup klik tunnel lama ➔ **Configure**).*

2. **Install `cloudflared` di Windows PC Baru**
   Pada bagian **Install and run a connector**, pilih **Windows** (64-bit). Anda bisa menginstall dengan salah satu cara berikut:
   * Download file installer `.msi` dari halaman dashboard Cloudflare lalu jalankan.
   * Atau lewat PowerShell (**Run as Administrator**):
     ```powershell
     winget install --id Cloudflare.cloudflared
     ```

3. **Pasang Sebagai Windows Service Otomatis**
   * Buka **Command Prompt / PowerShell sebagai Administrator** (**Run as Administrator**).
   * Salin perintah yang tertera di halaman Cloudflare Zero Trust, bentuknya seperti ini:
     ```powershell
     cloudflared.exe service install <TOKEN_TUNNEL_DARI_CLOUDFLARE>
     ```
   * Jika berhasil, `Cloudflared` akan langsung berjalan di background sebagai Windows Service dan otomatis menyala setiap kali PC dinyalakan ulang.

   *Untuk memastikan statusnya sudah berjalan, cek dengan perintah:*
   ```powershell
   Get-Service Cloudflared
   ```

---

## TAHAP 3: Mengarahkan Domain ke Local Server

1. Masih di halaman konfigurasi Tunnel pada Cloudflare Zero Trust Dashboard, buka tab **Public Hostname** ➔ klik **Add a public hostname**.
2. Isi kolom berikut:
   * **Subdomain:** isi nama subdomain yang diinginkan (contoh: `live2`)
   * **Domain:** pilih domain Anda yang sudah aktif di Cloudflare
   * **Service Type:** `HTTP`
   * **URL:** `localhost:7575` *(wajib sama dengan angka `PORT=` di file `.env` PC baru)*
3. Klik **Save hostname**.

Tunggu sekitar 10–30 detik, lalu coba buka `https://subdomain.domainanda.com` dari HP atau browser mana saja.

---

## TAHAP 4: Pengaturan Tambahan (Jika Menggunakan Fitur YouTube OAuth)

Jika Anda menggunakan integrasi YouTube API (auto start/stop & connect channel) di subdomain baru:
1. Buka **Google Cloud Console** ➔ **APIs & Services** ➔ **Credentials**.
2. Edit **OAuth 2.0 Client ID** Anda.
3. Pada bagian **Authorized redirect URIs**, tambahkan URI baru sesuai domain PC baru:
   ```text
   https://subdomain.domainanda.com/auth/youtube/callback
   ```
4. Simpan perubahan agar proses otorisasi channel YouTube tidak terkena error `redirect_uri_mismatch`.

---

## Opsi Cepat Tanpa Domain (Quick Tunnel / Testing Sementara)

Jika di PC lain hanya ingin mengetes sementara tanpa menghubungkan domain sendiri, tidak perlu membuat tunnel di dashboard Zero Trust. Cukup install `cloudflared`, pastikan server lokal (`npm start`) menyala, lalu jalankan:
```powershell
cloudflared tunnel --url http://localhost:7575
```
Cloudflare akan memberikan URL HTTPS sementara berakhiran `.trycloudflare.com` yang aktif selama jendela terminal tersebut tidak ditutup.

---

## Troubleshooting Ringkas

| Masalah | Penyebab & Solusi |
| :--- | :--- |
| **Error 502 Bad Gateway** di domain Cloudflare | Pastikan aplikasi Node.js (`npm start`) di PC baru sedang berjalan dan nomor port di `.env` sama dengan di **Public Hostname** (`localhost:7575`). |
| **Error saat upload video besar** | Cloudflare Free membatasi ukuran request HTTP standar maksimal 100 MB. Di StreamFlow gunakan fitur upload **Gallery** (yang memakai chunked upload TUS) atau **Import dari Google Drive**. |
| **Koneksi lambat / putus-nyambung** | Pastikan tidak ada 2 PC berbeda yang menjalankan **Token Tunnel yang sama** secara bersamaan. |
| **Perintah `cloudflared service install` ditolak** | Pastikan Command Prompt / PowerShell dibuka menggunakan **Run as Administrator**. |

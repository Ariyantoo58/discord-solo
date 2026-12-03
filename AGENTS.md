# Setup Discord Solo untuk agent

Jalankan Solo dari desktop Windows dengan Chrome yang tampil di layar. Untuk penggunaan dengan akun Discord asli, gunakan `BROWSER_HEADLESS=false` dan verifikasi jendela Chrome sebelum menjalankan export. Dashboard dan Chrome berjalan di Windows. PostgreSQL berjalan di Docker Desktop.

## Cek instalasi yang sudah berjalan

Jalankan perintah dari root repo. Cek dashboard sebelum memulai instance baru.

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:18610/api/auth/state' -TimeoutSec 4
```

Jika dashboard merespons, gunakan instance tersebut. Periksa status di halaman **Account** dan **Export** sebelum merestart aplikasi atau menjalankan job. Database menyimpan checkpoint export, dan `DATA_DIR` menyimpan profil Chrome serta hasil export. Gunakan database dan `DATA_DIR` yang sama saat melanjutkan instalasi.

Jalankan `npm.cmd run start:windows` untuk memulai atau melanjutkan instalasi. Launcher memakai service `db` dari proyek Compose `discord-solo`, di `127.0.0.1:18611`, dengan volume `discord-solo_discord-solo-pgdata`. Profil Chrome, media, dan ZIP tetap berada di `runtime/discord-solo-preview/app-data`, atau di lokasi yang disetel lewat `SOLO_WINDOWS_DATA_DIR` di `.env`. Pertahankan direktori dan volume tersebut saat restart. Jika port 18611 dipakai cluster PostgreSQL native lama, hentikan cluster itu sebelum memulai Solo. Perintah `docker compose down -v` akan menghapus volume data.

## Setup baru dengan PowerShell

1. Siapkan Node.js 22.15 atau lebih baru, Google Chrome, dan Docker Desktop dengan Linux containers. Jalankan PowerShell di sesi desktop yang ingin menampilkan Chrome.
2. Salin `.env.example` ke `.env` untuk instalasi baru. Isi `SOLO_DB_PASSWORD` dengan password acak yang panjang. Simpan password di konfigurasi lokal. Pada instalasi yang sudah ada, pertahankan password volume PostgreSQL yang digunakan.

   ```dotenv
   SOLO_DB_PASSWORD=GANTI_DENGAN_PASSWORD_ACAK
   BROWSER_HEADLESS=false
   ```

   Jika Chrome terpasang di lokasi khusus, isi `BROWSER_EXECUTABLE_PATH` dengan path absolut ke `chrome.exe`. Periksa juga environment PowerShell. Nilai yang sudah aktif di proses mengambil prioritas atas `.env` saat memakai `node --env-file`.

3. Instal dependensi dan build dashboard.

   ```powershell
   npm.cmd ci
   npm.cmd --prefix web ci
   npm.cmd --prefix web run build -- --configLoader native
   ```

4. Buat akun pemilik satu kali untuk database baru melalui prompt interaktif. Skrip ini juga menjalankan migrasi. Menjalankannya lagi akan mengganti akun pemilik dan menutup sesi dashboard yang lama.

   ```powershell
   npm.cmd run start:windows -- --set-owner
   ```

5. Jalankan aplikasi di terminal desktop.

   ```powershell
   npm.cmd run start:windows
   ```

6. Buka `http://127.0.0.1:18610`, masuk dengan akun pemilik Solo, lalu pilih **Account → Connect Discord account**. Jika akun sudah tersimpan dan membutuhkan login lagi, gunakan **Sign in again**. Pemilik menyelesaikan login Discord di tampilan yang dibuka Solo.

## Verifikasi Chrome dan hentikan aplikasi

- Setelah Discord mulai dibuka, pastikan jendela Chrome milik Solo terlihat di desktop dan log `[browser] launched` mencatat `headless: false`. Cek koneksi Discord di halaman **Account**.
- Jika dashboard hidup tetapi Chrome belum tampil, cek apakah koneksi Discord sudah dimulai. Jika log mencatat `headless: true`, periksa override `BROWSER_HEADLESS` di environment proses dan jalankan ulang dari sesi desktop dengan nilai `false`. Compose menjalankan Chrome melalui Xvfb. Untuk melihat jendelanya di desktop, gunakan setup native di atas.
- Untuk proses lokal di foreground, tekan `Ctrl+C` dan tunggu log `shutdown complete`. Gunakan **Cancel** di halaman **Export** jika pengguna meminta job berhenti. Tombol **Resume** memakai checkpoint yang tersimpan.
- Gunakan Discord simulasi untuk pengujian otomatis. Jalankan export terhadap akun asli hanya sesuai cakupan yang diminta pengguna.

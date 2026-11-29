# Setup Discord Solo untuk agent

Jalankan Solo dari desktop Windows dengan Chrome yang tampil di layar. Untuk penggunaan dengan akun Discord asli, gunakan `BROWSER_HEADLESS=false` dan verifikasi jendela Chrome sebelum menjalankan export. Jalur lokal di bawah memakai PowerShell dan PostgreSQL native.

## Cek instalasi yang sudah berjalan

Jalankan perintah dari root repo. Cek dashboard sebelum memulai instance baru.

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:18610/api/auth/state' -TimeoutSec 4
```

Jika dashboard merespons, gunakan instance tersebut. Periksa status di halaman **Akun** dan **Export** sebelum merestart aplikasi atau menjalankan job. Database menyimpan checkpoint export, dan `DATA_DIR` menyimpan profil Chrome serta hasil export. Gunakan database dan `DATA_DIR` yang sama saat melanjutkan instalasi.

Beberapa workspace memakai launcher lokal `runtime/discord-solo-preview/start.mjs`, PostgreSQL di port `18611`, dan `DATA_DIR=./runtime/discord-solo-preview/app-data`. Folder `runtime/` bersifat lokal. Jika launcher itu tersedia dan instance sudah berhenti, periksa pengaturannya, pastikan `.env` memuat `BROWSER_HEADLESS=false`, lalu jalankan kembali dengan `node --env-file=.env runtime/discord-solo-preview/start.mjs`.

## Setup baru dengan PowerShell

1. Siapkan Node.js 22.15 atau lebih baru, Google Chrome, dan layanan PostgreSQL. Jalankan PowerShell di sesi desktop yang ingin menampilkan Chrome. Jika `psql.exe` belum ada di PATH, gunakan executable dari folder `bin` instalasi PostgreSQL.
2. Pada instalasi baru, masuk ke `psql` sebagai administrator PostgreSQL. Contoh ini memakai port PostgreSQL `5432`. Gunakan port layanan yang benar pada kedua langkah.

   ```powershell
   psql -h 127.0.0.1 -p 5432 -U postgres -d postgres -W
   ```

   ```sql
   CREATE ROLE solo LOGIN;
   \password solo
   CREATE DATABASE discord_solo OWNER solo;
   \q
   ```

3. Buat `.env` dengan konfigurasi di bawah. Isi `DATABASE_URL` dengan password role `solo` yang sudah di-URL-encode. Buat `SOLO_SECRET_KEY` berupa 64 karakter heksadesimal dari 32 byte acak, lalu simpan langsung di `.env`. Simpan password dan key di konfigurasi lokal.

   ```dotenv
   HOST=127.0.0.1
   PORT=18610
   PUBLIC_ORIGIN=http://127.0.0.1:18610,http://localhost:18610
   COOKIE_SECURE=false
   DATABASE_URL=postgres://solo:PASSWORD_URL_ENCODED@127.0.0.1:5432/discord_solo
   DATA_DIR=./data
   SOLO_SECRET_KEY=GANTI_DENGAN_64_KARAKTER_HEKSADESIMAL
   BROWSER_CHANNEL=chrome
   BROWSER_HEADLESS=false
   ```

   Jika Chrome terpasang di lokasi khusus, isi `BROWSER_EXECUTABLE_PATH` dengan path absolut ke `chrome.exe`. Periksa juga environment PowerShell. Nilai yang sudah aktif di proses mengambil prioritas atas `.env` saat memakai `node --env-file`.

4. Instal dependensi dan build dashboard.

   ```powershell
   npm.cmd ci
   npm.cmd --prefix web ci
   npm.cmd --prefix web run build -- --configLoader native
   ```

5. Buat akun pemilik satu kali untuk database baru melalui prompt interaktif. Skrip ini juga menjalankan migrasi. Menjalankannya lagi akan mengganti akun pemilik dan menutup sesi dashboard yang lama.

   ```powershell
   node --env-file=.env scripts/set-owner.js
   ```

6. Jalankan aplikasi di terminal desktop.

   ```powershell
   node --env-file=.env src/main.js
   ```

7. Buka `http://127.0.0.1:18610`, masuk dengan akun pemilik Solo, lalu pilih **Akun → Hubungkan akun Discord**. Jika akun sudah tersimpan dan membutuhkan login lagi, gunakan **Login ulang**. Pemilik menyelesaikan login Discord di tampilan yang dibuka Solo.

## Verifikasi Chrome dan hentikan aplikasi

- Setelah Discord mulai dibuka, pastikan jendela Chrome milik Solo terlihat di desktop dan log `[browser] launched` mencatat `headless: false`. Cek koneksi Discord di halaman **Akun**.
- Jika dashboard hidup tetapi Chrome belum tampil, cek apakah koneksi Discord sudah dimulai. Jika log mencatat `headless: true`, periksa override `BROWSER_HEADLESS` di environment proses dan jalankan ulang dari sesi desktop dengan nilai `false`. Compose menjalankan Chrome melalui Xvfb. Untuk melihat jendelanya di desktop, gunakan setup native di atas.
- Untuk proses lokal di foreground, tekan `Ctrl+C` dan tunggu log `shutdown complete`. Gunakan **Batalkan** di halaman **Export** jika pengguna meminta job berhenti. Tombol **Lanjutkan** memakai checkpoint yang tersimpan.
- Gunakan Discord simulasi untuk pengujian otomatis. Jalankan export terhadap akun asli hanya sesuai cakupan yang diminta pengguna.

# Discord Solo 0.3.0: QA pakai akun Discord beneran (buat Ari)

Versi: 0.3.0 (commit f143dfd, 2026-11-27). Ini app buat SATU akun Discord: pantau semua pesan masuk secara live,
export semuanya sekali klik, dan AI buat nyaring peluang / filter AI sendiri di channel / DM yang dipilih.
Semua test kita sejauh ini pakai Discord PALSU (fake server di test/). Belum pernah dicoba ke Discord beneran.
Itu tugas QA ini.

## 0. Sebelum mulai (penting)
- Pakai akun Discord BENERAN, tapi JANGAN akun utama lu / akun yang dipakai buat klien. Discord bisa curiga
  sama login otomatis (captcha, kunci akun). Pakai akun kedua yang aman kalau kenapa-kenapa.
- Siapin akun Discord KEDUA buat ngirim pesan tes ke akun pertama (DM, group DM, dan pesan di server yang sama).
- App ini cuma kebuka di 127.0.0.1:18610 di mesin yang jalanin (sengaja, karena dia megang sesi Discord).
- Jangan commit / share file .env atau isi folder runtime/ (isinya sesi Discord + database).

## 1. Setup (Docker)
```
cp .env.example .env && chmod 600 .env
#   SOLO_DB_PASSWORD = password acak panjang
#   SOLO_SECRET_KEY  = hasil: openssl rand -hex 32
#   AI_BASE_URL / AI_API_KEY / AI_SOCKET_PATH = KOSONGIN (AI kantor gak dipakai di sisi lu; pakai key lu sendiri, langkah 3)
#   SOLO_AI_SOCKET_DIR = KOSONGIN atau ./runtime/ai-tunnel
#   SOLO_TZ = Asia/Jakarta (default; set SEBELUM connect pertama)
docker compose up -d db
docker compose build app
docker compose run --rm -it app node scripts/set-owner.js     # bikin login owner (cuma 1)
docker compose up -d app                                      # buka http://127.0.0.1:18610
```
Kalau di server / VPS: buka lewat SSH tunnel dengan port SAMA di dua sisi: `ssh -N -L 18610:127.0.0.1:18610 <host>`.

## 2. Connect akun Discord
Login owner -> Akun -> "Hubungkan akun Discord" -> login di layar live (termasuk 2FA / captcha kalau muncul).

## 3. AI pakai key lu sendiri
Pengaturan -> Pengaturan AI -> pilih "Kunci API sendiri": Base URL OpenAI-compatible (contoh https://api.openai.com/v1), model
(contoh gpt-5.5 atau gpt-4o-mini), API key lu. Filter lead (sama dengan jala) udah otomatis ke-load di install baru.

## 4. CHECKLIST (3 poin dari Victor, kata-katanya persis)
Isi tiap baris: PASS / FAIL + catatan + screenshot kalau FAIL atau aneh.

Hasil QA 28 November 2026. Centang berarti seluruh skenario pada baris itu sudah lulus dengan akun asli. Hasil simulasi dicatat di tiap baris.

### A. "real time monitoring of every incoming messages on your discord account"
- [x] A1. DM dari akun kedua muncul di halaman Live dalam beberapa detik. **PASS** — 3 DM terdeteksi lewat WebSocket dan tersimpan di feed.
- [x] A2. Group DM muncul di Live. **PASS** — `QA-ARI-GROUP` diterima lewat WebSocket dengan klasifikasi `group_dm`.
- [x] A3. Pesan di channel server muncul di Live (server yang channel-nya gak dicentang apa-apa juga). **PASS** — 6 pesan dari channel yang belum dipantau terdeteksi lewat WebSocket dan tersimpan di feed.
- [ ] A4. Balasan di thread dan post forum baru muncul di Live. **Simulasi lulus** untuk balasan thread dan catch-up forum. **Manual** — kirim `QA-ARI-THREAD` dan `QA-ARI-FORUM`.
- [ ] A5. Gambar / file di pesan ikut kebuka. **FAIL** — `QA-ARI-FILE` dengan satu lampiran diterima di group DM. Di Live nama file tampil tanpa tautan, tombol, atau pratinjau untuk membukanya. [Tangkapan layar](runtime/qa-ari-a5-attachment.png).
- [ ] A6. Server besar (lebih dari 75.000 member) juga masuk: Pengaturan -> "Pantau server besar juga" nyala (default). **Simulasi lulus**. Pengaturan aktif pada akun asli. Game Dev Network ditandai `large` oleh Discord dan tercatat memiliki 72.616 anggota. Satu pesan biasa dari server ini diterima lewat WebSocket dan tersimpan di feed. Ambang 75.000+ masih perlu diuji dengan akun asli.
- [x] A7. Filter di Live jalan: per server / per channel / DMs / "Dipantau saja". **PASS** — keempat filter diverifikasi lewat API dengan pesan dari akun uji.
- [x] A8. Stop app (atau `docker compose restart app`), kirim beberapa pesan selama mati, nyalain lagi: pesan yang
      masuk waktu mati ikut ketarik (catch-up), sesi Discord gak perlu login ulang. **PASS** — aplikasi berhenti 70 detik (21.27.34–21.28.44 WIB), terhubung kembali tanpa login ulang, dan menyimpan 5 pesan dari jendela tersebut sebagai `backfill`, termasuk DM `QA-ARI-CATCHUP`. Dua celah pesan selesai diproses.

### B. "one-time export button of everything, server channels, DMs, etc (for DMs, make sure they on your "direct messages" panel like we discussed)"
- [ ] B1. Export -> "Export semua": muncul konfirmasi + perkiraan (jumlah baca, file, durasi), lalu jalan. **Akun asli, sebagian lulus** — konfirmasi dan ketiga perkiraan tampil di browser. Ekspor khusus DM selama 50 detik selesai dengan 3 pesan. **Simulasi lulus** sampai job ekspor penuh selesai. Cakupan akun asli dibatasi sesuai pilihan pemilik.
- [ ] B2. Daftar DM di hasil export = PERSIS daftar di panel "Direct Messages" Discord akun itu (orang yang sama,
      termasuk group DM). Bandingin pakai screenshot panel DM di Discord vs hasil export. (Poin ini yang Victor tekankan.) **Simulasi lulus** — 5 DM cocok. **Manual** — perlu panel Direct Messages sebagai pembanding arsip ekspor ringan akun asli.
- [ ] B3. Semua server + channel + thread / post forum ada di export. **Simulasi lulus** — 54 channel diperiksa, termasuk thread dan forum. Ekspor akun asli dibatasi pada DM.
- [x] B4. Arsip HTML kebuka OFFLINE (tanpa internet) + ada JSON mentah + media (gambar / file) ikut ke-download. **PASS** — pada ekspor ringan akun asli dengan rentang 5 detik, SHA-256 ZIP cocok, JSON berisi satu pesan, lampiran uji terpetakan ke file di arsip, dan viewer terbuka offline tanpa error halaman.
- [ ] B5. Kalau kena batas baca, export pause sendiri lalu lanjut sendiri; akun gak kena kunci / captcha. **Simulasi lulus** untuk jeda dan lanjut otomatis. Bukti akun asli bergantung pada apakah batas tercapai secara alami.

### C. ""monitoring" of certain server channels and DMs for opportunities and/or other AI-specific filtering"
AI akun asli dilewati sesuai pilihan pemilik. Hasil di bawah berasal dari AI tiruan.

- [ ] C1. Live -> "Pilih yang dipantau": centang "leads" di 1 channel + 1 DM. **Simulasi lulus** melalui UI.
- [ ] C2. Dari akun kedua kirim pesan yang jelas nyari jasa (contoh: "looking for a unity dev to build a small mobile
      game, budget 1500 usd, dm me") -> muncul sebagai lead di halaman Leads. **Simulasi campuran** — channel dan DM lulus di E2E, tetapi tes integrasi lead DM gagal lagi saat diulang.
- [ ] C3. Pesan biasa / ngobrol ("lol nice build") -> BUKAN lead. **Simulasi lulus** untuk penolakan pesan non-lead.
- [ ] C4. Tab "Filter AI": bikin filter sendiri (contoh: "pesan yang minta revisi atau komplain"), pasang di 1 channel /
      DM, kirim pesan yang cocok dan yang gak cocok -> cuma yang cocok ketandain. **Simulasi lulus** untuk penetapan filter dan hasil cocok/tidak cocok.
- [ ] C5. Cuma pesan SETELAH dicentang yang dinilai (pesan lama gak ikut). **Simulasi lulus**.
- [ ] C6. Matiin key AI / salahin key-nya -> app gak crash, lead nunggu ("AI belum tersambung"), nyala lagi pas key bener. **Simulasi lulus** untuk 401 dan pemulihan antrean setelah gateway kembali. AI akun asli dilewati sesuai pilihan pemilik.

### D. Umum
- [ ] D1. Selama test, akun Discord gak kena captcha / kunci / logout paksa. Kalau kena: catat kapan, lagi ngapain. **Akun asli, sebagian lulus** — selama pemantauan terakhir sesi tetap tersambung dan pembacaan tidak diblokir. Periksa lagi setelah skenario yang tersisa.
- [ ] D2. Gak ada error merah di UI; kalau ada, screenshot + `docker compose logs app --tail 200`. **Akun asli, sebagian lulus** — enam tab dan konfirmasi ekspor diperiksa di browser tanpa pesan error merah atau exception halaman. Periksa lagi saat restart dan ekspor.

## 5. Laporan
Log lokal: [E2E browser](runtime/qa-full.final.log), [Docker First Day](runtime/qa-docker-firstday.log), [pemulihan sesi Docker](runtime/qa-docker-recreate.log), [Vitest Linux](runtime/qa-vitest-linux-final.log), [uji ulang AI](runtime/qa-ai-retest.log). Tangkapan layar simulasi: [Live](runtime/qa-screens-final/06-live-feed.png), [konfirmasi ekspor](runtime/qa-screens-final/09-export-all-confirm.png), [arsip offline](runtime/qa-screens-final/11-archive-home.png).

Balas di task ClickUp ini atau DM Victor: checklist di atas yang udah diisi + screenshot. Bug yang ketemu: langkah
buat ngulang, yang diharapkan vs yang kejadian.

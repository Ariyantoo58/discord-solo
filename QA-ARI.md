# Discord Solo 0.3.0: QA pakai akun Discord beneran (buat Ari)

Versi: 0.3.0 (commit f143dfd, 2026-11-27). Ini app buat SATU akun Discord: pantau semua pesan masuk secara live,
export semuanya sekali klik, dan AI buat nyaring peluang / filter AI sendiri di channel / DM yang dipilih.
Panduan ini dipakai untuk QA dengan akun Discord asli. Hasil uji akun asli dan uji ulang simulasi dicatat di bawah.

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
Langkah di bawah mencatat alur yang dipakai saat QA awal. Pada kode saat ini, masuk lewat **Akun Claude**, lalu pilih akun aktif di **Pengaturan → Layanan AI**. Uji C6 saat ini memakai sesi Claude yang kedaluwarsa dan pemeriksaan ulang akun. [Hasil uji ulang](#7-qa-ulang-setelah-integrasi-akun-claude-pada-1-desember-2026)

Pengaturan -> Pengaturan AI -> pilih "Kunci API sendiri": Base URL OpenAI-compatible (contoh https://api.openai.com/v1), model
(contoh gpt-5.5 atau gpt-4o-mini), API key lu. Filter lead (sama dengan jala) udah otomatis ke-load di install baru.

## 4. CHECKLIST (3 poin dari Victor, kata-katanya persis)
Isi tiap baris: PASS / FAIL + catatan + screenshot kalau FAIL atau aneh.

Hasil QA akun asli dicatat pada 28 November 2026. Centang di daftar A–D berarti seluruh skenario pada baris itu sudah lulus dengan akun asli. Hasil uji ulang simulasi 30 November 2026 juga dicatat di bawah.

### A. "real time monitoring of every incoming messages on your discord account"
- [x] A1. DM dari akun kedua muncul di halaman Live dalam beberapa detik. **PASS** — 3 DM terdeteksi lewat WebSocket dan tersimpan di feed.
- [x] A2. Group DM muncul di Live. **PASS** — `QA-ARI-GROUP` diterima lewat WebSocket dengan klasifikasi `group_dm`.
- [x] A3. Pesan di channel server muncul di Live (server yang channel-nya gak dicentang apa-apa juga). **PASS** — 6 pesan dari channel yang belum dipantau terdeteksi lewat WebSocket dan tersimpan di feed.
- [ ] A4. Balasan di thread dan post forum baru muncul di Live. **Simulasi lulus** untuk balasan thread dan catch-up forum. **Manual** — kirim `QA-ARI-THREAD` dan `QA-ARI-FORUM`.
- [ ] A5. Gambar / file di pesan ikut kebuka. **FAIL** — `QA-ARI-FILE` dengan satu lampiran diterima di group DM. Di Live nama file tampil tanpa tautan, tombol, atau pratinjau untuk membukanya. Uji ulang mereproduksi hasil yang sama dengan `qa-a5.txt` di group DM simulasi. [Akun asli](runtime/qa-ari-a5-attachment.png) · [Simulasi](runtime/qa-lengkap-2026-11-30/screens/live-attachment-a5.png).
- [ ] A6. Server besar (lebih dari 75.000 member) juga masuk: Pengaturan -> "Pantau server besar juga" nyala (default). **Simulasi lulus**. Pengaturan aktif pada akun asli. Game Dev Network ditandai `large` oleh Discord dan tercatat memiliki 72.616 anggota. Satu pesan biasa dari server ini diterima lewat WebSocket dan tersimpan di feed. Ambang 75.000+ masih perlu diuji dengan akun asli.
- [x] A7. Filter di Live jalan: per server / per channel / DMs / "Dipantau saja". **PASS** — keempat filter diverifikasi lewat API dengan pesan dari akun uji.
- [x] A8. Stop app (atau `docker compose restart app`), kirim beberapa pesan selama mati, nyalain lagi: pesan yang
      masuk waktu mati ikut ketarik (catch-up), sesi Discord gak perlu login ulang. **PASS** — aplikasi berhenti 70 detik (21.27.34–21.28.44 WIB), terhubung kembali tanpa login ulang, dan menyimpan 5 pesan dari jendela tersebut sebagai `backfill`, termasuk DM `QA-ARI-CATCHUP`. Dua celah pesan selesai diproses.

### B. "one-time export button of everything, server channels, DMs, etc (for DMs, make sure they on your "direct messages" panel like we discussed)"
- [ ] B1. Export -> "Export semua": muncul konfirmasi + perkiraan (jumlah baca, file, durasi), lalu jalan. **Akun asli, sebagian lulus** — konfirmasi dan ketiga perkiraan tampil di browser. Ekspor khusus DM selama 50 detik selesai dengan 3 pesan. **Simulasi lulus** di Windows dan Linux. Konfirmasi menampilkan **Perkiraan minimum**, dan job ekspor penuh selesai. Cakupan akun asli dibatasi sesuai pilihan pemilik.
- [ ] B2. Daftar DM di hasil export = PERSIS daftar di panel "Direct Messages" Discord akun itu (orang yang sama,
      termasuk group DM). Bandingin pakai screenshot panel DM di Discord vs hasil export. (Poin ini yang Victor tekankan.) **Simulasi lulus** — 5 DM cocok. **Manual** — perlu panel Direct Messages sebagai pembanding arsip ekspor ringan akun asli.
- [ ] B3. Semua server + channel + thread / post forum ada di export. **Simulasi lulus** — 54 channel diperiksa, termasuk thread dan forum. Ekspor akun asli dibatasi pada DM.
- [x] B4. Arsip HTML kebuka OFFLINE (tanpa internet) + ada JSON mentah + media (gambar / file) ikut ke-download. **PASS** — pada ekspor ringan akun asli dengan rentang 5 detik, SHA-256 ZIP cocok, JSON berisi satu pesan, lampiran uji terpetakan ke file di arsip, dan viewer terbuka offline tanpa error halaman.
- [ ] B5. Kalau kena batas baca, export pause sendiri lalu lanjut sendiri; akun gak kena kunci / captcha. **Simulasi lulus** untuk jeda dan lanjut otomatis. Bukti akun asli bergantung pada apakah batas tercapai secara alami.

### C. ""monitoring" of certain server channels and DMs for opportunities and/or other AI-specific filtering"
AI dengan akun Discord asli dilewati sesuai pilihan pemilik. Uji ulang 30 November memakai Discord simulasi. Untuk C2 dan C4, aplikasi juga diuji dengan gateway AI nyata.

- [ ] C1. Live -> "Pilih yang dipantau": centang "leads" di 1 channel + 1 DM. **Simulasi lulus** melalui UI.
- [ ] C2. Dari akun kedua kirim pesan yang jelas nyari jasa (contoh: "looking for a unity dev to build a small mobile
      game, budget 1500 usd, dm me") -> muncul sebagai lead di halaman Leads. **Simulasi lulus** — channel dan DM lulus di E2E dan tes integrasi lead DM lulus. Dengan gateway AI nyata, DM lowongan sintetis tersimpan sebagai `approved` tier 2 dan tampil di Leads.
- [ ] C3. Pesan biasa / ngobrol ("lol nice build") -> BUKAN lead. **Simulasi lulus** untuk penolakan pesan non-lead.
- [ ] C4. Tab "Filter AI": bikin filter sendiri (contoh: "pesan yang minta revisi atau komplain"), pasang di 1 channel /
      DM, kirim pesan yang cocok dan yang gak cocok -> cuma yang cocok ketandain. **Simulasi lulus** untuk penetapan filter dan hasil cocok/tidak cocok. Gateway AI nyata mencocokkan permintaan penawaran dan menandai obrolan biasa sebagai tidak cocok. Kedua hasil tampil di Filter AI.
- [ ] C5. Cuma pesan SETELAH dicentang yang dinilai (pesan lama gak ikut). **Simulasi lulus**.
- [ ] C6. Matiin key AI / salahin key-nya -> app gak crash, lead nunggu ("AI belum tersambung"), nyala lagi pas key bener. **Simulasi lulus** untuk 401 dan pemulihan antrean setelah gateway kembali. AI akun asli dilewati sesuai pilihan pemilik.

### D. Umum
- [ ] D1. Selama test, akun Discord gak kena captcha / kunci / logout paksa. Kalau kena: catat kapan, lagi ngapain. **Akun asli, sebagian lulus** — selama pemantauan terakhir sesi tetap tersambung dan pembacaan tidak diblokir. Periksa lagi setelah skenario yang tersisa.
- [ ] D2. Gak ada error merah di UI; kalau ada, screenshot + `docker compose logs app --tail 200`. **Akun asli, sebagian lulus** — enam tab dan konfirmasi ekspor diperiksa di browser tanpa pesan error merah atau exception halaman. Periksa lagi saat restart dan ekspor.

### Uji ulang dengan Discord simulasi pada 30 November 2026

- [x] A4 dan A6. Balasan thread, catch-up forum, dan pemantauan server besar lulus. [E2E Windows](runtime/qa-lengkap-2026-11-30/windows-full.log) · [Vitest](runtime/qa-lengkap-2026-11-30/vitest.log)
- [x] B1–B5. Konfirmasi dan ekspor penuh, kecocokan panel DM, isi ZIP, viewer offline, dan jeda serta lanjut setelah batas baca lulus. E2E lulus **33/33** di Windows dan **33/33** di Linux. [E2E Windows](runtime/qa-lengkap-2026-11-30/windows-full.log) · [E2E Linux](runtime/qa-lengkap-2026-11-30/linux-full.log) · [Batas baca](runtime/qa-stage5/budget-and-confirmation.log) · [Viewer offline](runtime/qa-lengkap-2026-11-30/viewer-file.log)
- [x] C1–C6. Penetapan Leads dan Filter AI, hasil penilaian, batas cakupan, dan pemulihan antrean lulus di suite otomatis. Vitest lulus **148/148**. [Vitest](runtime/qa-lengkap-2026-11-30/vitest.log)
- [x] C2 dan C4. Keempat panggilan ke gateway AI nyata berhasil, hasil tersimpan, dan tampil di dashboard. [Hasil QA AI](runtime/qa-lengkap-2026-11-30/results.json) · [Leads](runtime/qa-lengkap-2026-11-30/screens/leads-approved.png) · [Filter AI](runtime/qa-lengkap-2026-11-30/screens/filter-matched.png)

## 5. Laporan

- Instalasi Docker **11/11**, pemulihan sesi setelah kontainer dibuat ulang **7/7**, dan tunnel OpenSSH **4/4** lulus. [Instalasi Docker](runtime/qa-lengkap-2026-11-30/docker-firstday.log) · [Pemulihan Docker](runtime/qa-lengkap-2026-11-30/docker-b2-recreate.log) · [OpenSSH](runtime/qa-lengkap-2026-11-30/tunnel.log)
- Pembacaan riwayat ekspor **15/15**, viewer offline **53/53**, serta smoke test engine **6/6** lulus. Chrome terlihat di desktop Windows saat login ke Discord simulasi. [Riwayat ekspor](runtime/qa-lengkap-2026-11-30/export-history.log) · [Viewer](runtime/qa-lengkap-2026-11-30/viewer-file.log) · [Engine](runtime/qa-lengkap-2026-11-30/engine-smoke.log) · [Chrome](runtime/qa-lengkap-2026-11-30/native-chrome.log)
- Skenario login dan gangguan jaringan **14/14** lulus. Setelah gangguan 10 menit, Solo tersambung kembali dalam 0,8 detik dan pesan baru kembali diterima. Fixture Discord lulus **10/10** skenario. [Gangguan jaringan](runtime/qa-lengkap-2026-11-30/blockers-engine.log) · [Fixture Discord](runtime/qa-lengkap-2026-11-30/fake-selfcheck.log)
- Pengiriman ke Truck belum tersedia. Untuk lead sintetis yang sudah disetujui, `POST /api/leads/:id/truck` mengembalikan HTTP 501 `truck_not_available` meski `TRUCK_ENABLED=true` di lingkungan QA. [Hasil cek Truck](runtime/qa-lengkap-2026-11-30/truck-smoke.json)

Balas di task ClickUp ini atau DM Victor: checklist di atas yang udah diisi + screenshot. Bug yang ketemu: langkah
buat ngulang, yang diharapkan vs yang kejadian.

## 6. QA ulang keseluruhan pada 1 Desember 2026

Pengujian otomatis memakai Discord simulasi, database terpisah, dan penyedia AI lokal. Pemeriksaan akun asli mencakup dashboard, status sesi, dan ZIP yang sudah tersimpan.

| Skenario | Hasil QA ulang |
| --- | --- |
| A1–A3 | **PASS simulasi.** DM, group DM, dan pesan channel tanpa watch muncul di Live dalam sekitar 300 ms pada fixture. [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| A4 | **PASS simulasi.** Post forum baru dan balasan thread muncul di Live dengan parent forum yang benar. [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| A5 | **FAIL terulang.** Nama TXT dan PNG tampil di group DM. Pengujian menemukan nol kontrol untuk membuka atau melihat lampiran di Live. [Screenshot](runtime/qa-ari-2026-12-01/live-attachment-a5.png) |
| A6 | **PASS simulasi.** Server besar mendapat langganan dan pesannya muncul di Live. Dari tujuh server akun asli di cache, server terbesar tercatat memiliki 72.688 anggota sehingga ambang lebih dari 75.000 belum teruji pada akun itu. [Regresi browser](runtime/qa-ari-2026-12-01/full.log) · [Jumlah anggota server akun asli](runtime/qa-ari-2026-12-01/native-large-guilds.json) |
| A7 | **PASS simulasi.** Filter server, channel, DM, dan Dipantau saja membatasi hasil dengan tepat. [Regresi browser](runtime/qa-ari-2026-12-01/full.log) · [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| A8 | **PASS simulasi.** Satu DM dan satu pesan server yang dikirim saat aplikasi berhenti tersimpan sebagai `backfill` setelah restart. Jumlah login Discord tetap sama. [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| B1 | **PASS simulasi.** Konfirmasi Export semua menampilkan estimasi dan menghasilkan ZIP. [Regresi browser](runtime/qa-ari-2026-12-01/full.log) |
| B2 | **PASS simulasi dan cocok dengan cache akun asli.** Kelima percakapan cocok dengan panel Direct Messages fixture. Pada akun asli, 31 ID DM dan group DM dalam ZIP `172ccd48` persis sama dengan checkpoint job dan daftar yang disimpan dari Discord `READY`. Perbandingan visual dengan panel Discord asli pada waktu ekspor belum tersedia. [Regresi browser](runtime/qa-ari-2026-12-01/full.log) · [Perbandingan akun asli](runtime/qa-ari-2026-12-01/native-dm-panel.json) |
| B3 | **PASS simulasi.** Isi ZIP diperiksa terhadap 53 percakapan, termasuk thread dan forum. Arsip akun asli yang diperiksa memakai mode 50 pesan, satu server terpilih, 38 channel, dan 248 thread. [Regresi browser](runtime/qa-ari-2026-12-01/full.log) · [Cakupan arsip akun asli](runtime/qa-ari-2026-12-01/native-archive-scope.json) |
| B4 | **PASS simulasi dan hash ZIP akun asli cocok.** Viewer offline lulus 53 skenario, termasuk file dan gambar. ZIP akun asli berisi 3.224 pesan dan 2.032 file media menurut metadata job. [Viewer offline](runtime/qa-ari-2026-12-01/viewer.log) · [Pemeriksaan ZIP akun asli](runtime/qa-ari-2026-12-01/native-live.json) |
| B5 | **PASS simulasi.** Job dijeda oleh kuota, menunggu tenggat, lalu selesai otomatis dengan ID job yang sama. [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| C1–C4 | **PASS simulasi.** Pemilihan Leads di channel dan DM tersimpan. Lowongan disetujui, obrolan biasa ditolak, dan filter kustom membedakan pesan yang cocok dari yang tidak cocok. [Regresi browser](runtime/qa-ari-2026-12-01/full.log) · [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| C5–C6 | **PASS simulasi.** Pesan sebelum watch aktif tidak dinilai. Kunci sendiri yang salah memicu HTTP 401 dan lead tetap mengantre. Setelah kunci diperbaiki dan jeda berakhir, lead yang sama diproses. Pengujian ini memakai penyedia AI lokal. [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log) |
| D1–D2 | **PASS untuk pemeriksaan lokal.** Akun asli tetap terhubung, pembaca tidak diblokir, dan Chrome terlihat di desktop. Enam tab dashboard tidak menampilkan alert merah, exception halaman, atau respons API yang gagal. [Status akun](runtime/qa-ari-2026-12-01/native-live.json) · [Chrome](runtime/qa-ari-2026-12-01/native-window.json) · [Pemeriksaan UI](runtime/qa-ari-2026-12-01/native-ui.json) |

### Reproduksi A5

Kirim satu pesan group DM berisi file TXT dan gambar PNG dari fixture. Buka Live lalu periksa bagian lampiran pada kartu pesan. Hasil yang diharapkan adalah file bisa dibuka atau diunduh dan gambar bisa dibuka atau dipratinjau. Yang tampil hanya dua nama file. Kedua sumber file di CDN simulasi mengembalikan HTTP 200. Payload Live membawa nama dan ukuran, sementara komponen Live mencetak nama sebagai teks. [Bukti CDN dan payload](runtime/qa-ari-2026-12-01/live-attachment.json) · [Payload Live](src/monitor/ingest.js#L556) · [Render kartu Live](web/src/pages/Live.tsx#L462) · [Screenshot](runtime/qa-ari-2026-12-01/live-attachment-a5.png)

### Regresi dan instalasi

- Build dashboard, lint, dan **156/156** uji backend lulus. Regresi browser lulus **33/33** di Windows dan **33/33** di Linux. Uji tambahan checklist lulus **8/9** dengan A5 sebagai satu-satunya kegagalan. [Lint](runtime/qa-ari-2026-12-01/lint.log) · [Vitest](runtime/qa-ari-2026-12-01/vitest.log) · [Browser Windows](runtime/qa-ari-2026-12-01/full.log) · [Browser Linux](runtime/qa-ari-2026-12-01/linux-full-retry.log) · [Checklist](runtime/qa-ari-2026-12-01/checklist-cdn.log)
- Instalasi Docker **11/11**, pemulihan kontainer **7/7**, OpenSSH **4/4**, fixture Discord **10/10**, dan smoke test engine **6/6** lulus. [Docker](runtime/qa-ari-2026-12-01/docker-firstday.log) · [Pemulihan](runtime/qa-ari-2026-12-01/docker-b2.log) · [OpenSSH](runtime/qa-ari-2026-12-01/tunnel-retry.log) · [Fixture](runtime/qa-ari-2026-12-01/fake-selfcheck.log) · [Engine](runtime/qa-ari-2026-12-01/engine.log)
- Login dan gangguan jaringan lulus **14/14**. Dengan pengaturan waktu produksi, koneksi pulih dalam 1,6 detik setelah gangguan 1 menit dan 0,8 detik setelah gangguan 10 menit. Kedua uji menerima pesan baru setelah tersambung kembali. Uji diulang setelah Patchright menghentikan harness mandiri dengan event dari halaman yang sudah ditutup. Run ulang memakai penanganan event tersebut seperti pada startup aplikasi. [Run pertama](runtime/qa-ari-2026-12-01/blockers.log) · [Run hasil akhir](runtime/qa-ari-2026-12-01/blockers-retry.log)
- Riwayat dan pemulihan media lulus **17/17**. Penghitung media bergerak dalam 2,02 detik saat satu respons CDN ditahan lebih dari 10 detik. ZIP sebelumnya tetap tersedia saat percobaan ulang berlangsung. [Riwayat dan media](runtime/qa-ari-2026-12-01/export-history.log)
- Truck masih mengembalikan HTTP 501 `truck_not_available` untuk lead simulasi yang sudah disetujui dengan `TRUCK_ENABLED=true`. [Log checklist](runtime/qa-ari-2026-12-01/checklist-b5.log)

## 7. QA ulang setelah integrasi akun Claude pada 1 Desember 2026

QA memakai kode di direktori kerja dengan perubahan lokal integrasi Claude di atas commit `1434cb4`, Discord simulasi, database pengujian, dan Claude CLI simulasi. Untuk akun Discord asli, pemeriksaan mencakup status koneksi, navigasi dashboard, dan arsip yang sudah ada. Log dan tangkapan layar di `runtime/` tersedia pada workspace pengujian. Rujukan kode integrasi Claude mengacu pada salinan yang diuji.

| Checklist | Hasil uji ulang |
| --- | --- |
| A1–A4 | **PASS simulasi.** DM, group DM, pesan channel tanpa watch, post forum baru, dan balasan thread tampil di Live. Payload forum dan thread mencantumkan parent yang benar. [Log checklist](runtime/qa-ari-rerun-2026-12-01/checklist-retry.log) |
| A5 | **FAIL.** Pesan group DM dengan satu TXT dan satu PNG menampilkan kedua nama file sebagai teks. File tidak bisa dibuka atau diunduh dari Live, dan gambar tidak memiliki pratinjau. Kedua file mengembalikan HTTP 200 dari CDN simulasi. [Screenshot](runtime/qa-ari-rerun-2026-12-01/live-attachment-a5.png) · [Bukti CDN dan payload](runtime/qa-ari-rerun-2026-12-01/live-attachment.json) |
| A6–A8 | **PASS simulasi.** Server besar menerima langganan dan pesannya tampil. Filter server, channel, DM, dan Dipantau saja bekerja. Setelah restart, satu DM dan satu pesan server masuk sebagai `backfill` tanpa login Discord tambahan. Ambang 75.000 anggota belum diuji ulang dengan akun asli. [Browser Windows](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [Log checklist](runtime/qa-ari-rerun-2026-12-01/checklist-retry.log) |
| B1–B3 | **PASS simulasi.** Konfirmasi Export semua menampilkan estimasi lalu menghasilkan ZIP. Kelima DM dan group DM cocok dengan panel Direct Messages fixture. Cakupan ZIP diperiksa terhadap 53 percakapan, termasuk thread dan forum. Perbandingan visual dengan panel DM akun asli pada waktu ekspor masih terbuka. [Browser Windows](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [Browser Linux](runtime/qa-ari-rerun-2026-12-01/linux-full.log) |
| B4 | **PASS simulasi, FAIL untuk enam arsip lama pada instalasi lokal.** ZIP simulasi memuat JSON dan 67 file media. Viewer offline lulus 53 skenario. Pada instalasi lokal, tiga dari sembilan unduhan berstatus selesai memberi HTTP 200. SHA-256 arsip terkecil yang tersedia cocok dengan metadata. Enam tautan lain memberi HTTP 404 `file_missing`. [Viewer offline](runtime/qa-ari-rerun-2026-12-01/viewer-retry.log) · [Pemeriksaan ZIP lokal](runtime/qa-ari-rerun-2026-12-01/native-archives.log) |
| B5 | **PASS simulasi.** Harness memicu batas baca pada satu job, job menunggu sampai tenggat lalu selesai otomatis dengan ID yang sama. Batas baca alami belum diuji ulang dengan akun asli. [Log checklist](runtime/qa-ari-rerun-2026-12-01/checklist-retry.log) |
| C1–C4 | **PASS untuk perilaku yang terlihat pada simulasi.** Watch Leads tersimpan untuk channel dan DM. Lowongan disetujui dan obrolan biasa ditolak. Filter kustom menampilkan hasil cocok dengan nama aturan dan status ditangani. Uji integrasi juga memverifikasi pesan yang tidak cocok dan penetapan filter pada DM. Dua asersi browser lama terkait format request AI masih gagal. [Browser Windows](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [Uji integrasi Filter AI](test/integration/ai-filters.test.js#L93) |
| C5 | **FAIL pada catch-up menjelang aktivasi watch.** Pesan yang sudah diterima sebelum watch tetap di Live tanpa masuk antrean Leads. Pesan yang dibuat 620 ms sebelum watch dan baru diterima lewat catch-up justru dinilai oleh Leads dan Filter AI. [Log checklist](runtime/qa-ari-rerun-2026-12-01/checklist-boundaries-retry.log) · [Bukti kedua antrean](runtime/qa-ari-rerun-2026-12-01/watch-activation.json) |
| C6 | **FAIL pada status akun, PASS pada pemulihan antrean.** HTTP 401 menahan lead di antrean. Akun bisa tetap tampil **Aktif** saat `checked_at` punya presisi mikrodetik. Setelah pemeriksaan ulang, lead yang sama diproses dan `lastUsedAt` diperbarui. [Reproduksi terkontrol](runtime/qa-ari-rerun-2026-12-01/checklist-boundaries-retry.log) · [Audit timestamp](runtime/qa-ari-rerun-2026-12-01/claude-auth-audit.log) |
| D1–D2 | **PASS untuk status sesi dan navigasi.** Discord asli terhubung tanpa blokir baca. Jendela Chrome Solo terlihat. Ketujuh tab terbuka tanpa alert merah, exception halaman, atau kegagalan API saat navigasi. Temuan saat mengunduh arsip dicatat pada B4. [Dashboard dan status](runtime/qa-ari-rerun-2026-12-01/native-archives.log) · [Jendela Chrome](runtime/qa-ari-rerun-2026-12-01/native-window.json) |

### Reproduksi unduhan arsip lama

Buka **Export**, pilih job selesai `55503b4f`, lalu klik **Unduh ZIP**. Hasil yang diharapkan adalah ZIP terunduh jika tombol tersedia. Dashboard tetap menampilkan tombol, sedangkan permintaan unduh mengembalikan HTTP 404 `file_missing`. Enam ZIP terkait tidak ditemukan di direktori ekspor aktif. Penyebab file tidak tersedia belum terverifikasi. [Screenshot](runtime/qa-ari-rerun-2026-12-01/native-missing-archive.png) · [Respons unduhan](runtime/qa-ari-rerun-2026-12-01/native-archives.log) · [Pemeriksaan direktori ekspor](runtime/qa-ari-rerun-2026-12-01/native-export-files.json)

### Reproduksi penilaian pesan sebelum watch

Hentikan pemantauan Discord simulasi, kirim satu pesan ke DM, lalu aktifkan **Leads** dan satu **Filter AI** untuk DM itu sebelum memulai pemantauan kembali. Pesan seharusnya hanya masuk Live sebagai `backfill` karena dibuat sebelum watch aktif. Dalam uji ini, Leads dan Filter AI sama-sama menilai pesan. Keduanya memberi toleransi 60 detik sebelum waktu aktivasi. Pesan pembanding yang dibuat setelah aktivasi juga dinilai. [Screenshot Leads](runtime/qa-ari-rerun-2026-12-01/watch-activation-early-lead.png) · [Bukti kedua antrean](runtime/qa-ari-rerun-2026-12-01/watch-activation.json) · [Batas waktu penilaian](src/leads/catcher.js#L46)

### Reproduksi status Claude setelah HTTP 401

Pilih profil Claude aktif untuk Leads. Setelah memeriksa login profil, siapkan fixture untuk mengembalikan HTTP 401 dan kirim satu lowongan ke DM yang dipantau. Profil seharusnya berubah menjadi **Perlu login ulang**. Pada reproduksi, PostgreSQL menyimpan `checked_at` dengan pecahan detik `.216525` dan aplikasi mengirim kembali `.216`. Perbandingan saat memperbarui status menghasilkan `false`. Lead tetap `queued` dengan error `auth`, sementara profil masih `active`. [Screenshot](runtime/qa-ari-rerun-2026-12-01/claude-401-still-active.png) · [Audit timestamp](runtime/qa-ari-rerun-2026-12-01/claude-auth-audit.log) · [Pembaruan status](src/leads/ai-client.js#L76)

### Regresi dan instalasi

- Build dashboard dan lint lulus. Vitest lulus **156/157**. Uji forum gagal saat membaca tabel `lead` segera setelah pesan backfill tercatat. Uji tunggal mengulang kegagalan dan pemeriksaan database setelahnya menemukan lead yang sama dengan `source=gap_backfill`. [Build](runtime/qa-ari-rerun-2026-12-01/build.log) · [Lint](runtime/qa-ari-rerun-2026-12-01/lint.log) · [Vitest](runtime/qa-ari-rerun-2026-12-01/vitest.log) · [Uji fokus](runtime/qa-ari-rerun-2026-12-01/forum-retry.log) · [Pemeriksaan lead](runtime/qa-ari-rerun-2026-12-01/forum-audit.log)
- Regresi browser lulus **31/33** di Windows dan **31/33** di Linux. Kedua kegagalan memeriksa atribut `reasoning_effort` dan `strict` pada request HTTP yang dibuat ulang oleh fixture Claude CLI. Fixture meneruskan schema dan prompt, sementara kode aplikasi mengirim effort dan schema sebagai argumen CLI. Uji pemulihan job ekspor setelah proses dimatikan, tampilan ponsel 390 px, kedaluwarsa sesi Discord, dan logout pemilik lulus. [Browser Windows](runtime/qa-ari-rerun-2026-12-01/full-windows.log) · [Browser Linux](runtime/qa-ari-rerun-2026-12-01/linux-full.log) · [Fixture Claude](test/ai-stub/claude.mjs) · [Pemanggilan CLI](src/ai/claude-cli.js#L78)
- Checklist tambahan lulus **10/13**. Tiga kegagalan mencakup lampiran Live, penilaian pesan sebelum watch, dan status Claude setelah HTTP 401. Pemilihan akun Claude melalui dashboard dan tampilan Akun Claude pada lebar 390 px lulus. Truck tetap mengembalikan HTTP 501 `truck_not_available` untuk lead sintetis yang disetujui dengan `TRUCK_ENABLED=true`. [Log checklist](runtime/qa-ari-rerun-2026-12-01/checklist-boundaries-retry.log) · [Akun terpilih](runtime/qa-ari-rerun-2026-12-01/claude-account-selected.png) · [Tampilan ponsel](runtime/qa-ari-rerun-2026-12-01/claude-account-mobile.png)
- Instalasi Docker lulus **11/11**, pemulihan kontainer **7/7**, tunnel OpenSSH **4/4**, fixture Discord **10/10**, dan smoke test engine **6/6**. [Instalasi Docker](runtime/qa-ari-rerun-2026-12-01/docker-firstday.log) · [Pemulihan kontainer](runtime/qa-ari-rerun-2026-12-01/docker-b2.log) · [OpenSSH](runtime/qa-ari-rerun-2026-12-01/tunnel-retry.log) · [Fixture Discord](runtime/qa-ari-rerun-2026-12-01/fake-selfcheck-retry.log) · [Engine](runtime/qa-ari-rerun-2026-12-01/engine-retry.log)
- Riwayat ekspor dan pemulihan media lulus **17/17**. Progres media bergerak dalam 1,99 detik saat satu respons CDN ditahan lebih dari 10 detik. ZIP sebelumnya dapat diunduh selama percobaan ulang. [Riwayat dan media](runtime/qa-ari-rerun-2026-12-01/export-history-retry.log)
- Skenario login dan gangguan jaringan lulus **14/14**. Dengan pengaturan waktu produksi, koneksi pulih 4,4 detik setelah gangguan 1 menit dan 0,5 detik setelah gangguan 10 menit. Pesan baru diterima setelah kedua pemulihan. [Login dan gangguan jaringan](runtime/qa-ari-rerun-2026-12-01/blockers-retry.log)

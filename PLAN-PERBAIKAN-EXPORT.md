# Rencana perbaikan kecepatan dan kelengkapan export Discord Solo

Perbaikan ini menargetkan export berdasarkan rentang tanggal dengan cakupan server, DM, pesan, dan media yang sama. Job akun asli memeriksa 159 channel dalam 1 jam 43 menit dengan lebih dari 1.000 permintaan. Pada checkpoint 18.45 WIB, 1.606 thread lama sudah dibaca tanpa menambah pesan ke rentang. Pada 18.46 WIB, 689 lampiran di luar rentang ikut masuk antrean unduh. [Laporan anomali dan hasil reproduksi](QA-EXPORT-ANOMALI.md)

## 1. Tetapkan cakupan export yang konsisten

- Tetapkan satu waktu acuan saat membuat job. Untuk **Beberapa hari terakhir**, hitung kedua batas dari acuan itu, simpan di opsi job, dan tulis batas efektif ke `json/export.json` serta manifest viewer. Pada job lama yang dilanjutkan, gunakan batas yang tersimpan bersama checkpoint.
- Gunakan filter percakapan dan batas ID pesan yang sama untuk riwayat, profil yang berasal dari pesan, unduhan media, dan file di ZIP. Pilih lampiran berdasarkan referensi pesan yang masuk cakupan, termasuk lampiran pesan terusan. Sertakan profil dan aset yang diperlukan untuk pesan atau struktur yang tampil di viewer.
- Pertahankan pilihan **Pesan terbaru** melalui daftar ID pesan yang sudah diambil untuk job tersebut. Kerjakan seleksi dalam batch agar penggunaan memori tetap terkendali pada arsip besar.

**Kriteria lulus.** Pesan yang muncul sesudah job dibuat berada di luar ekspor 7 hari. ZIP mencatat tanggal efektif. Profil dan lampiran yang hanya dirujuk oleh pesan di luar rentang absen dari ZIP, termasuk saat file lama sudah tersimpan di disk. Media yang juga dirujuk oleh pesan dalam rentang tetap tersedia. [Penyimpanan batas waktu](src/export/runner.js#L277-L281) · [Seleksi isi arsip](src/export/build.js#L116-L143)

## 2. Kurangi permintaan pencarian dan pembacaan thread

- Simpan hasil pencarian thread aktif dan arsip per channel induk. Catat hasil lengkap, akses ditolak, dan pencarian belum lengkap. Jika pencarian gagal, tampilkan kegagalan dan sediakan **Lanjutkan** untuk memeriksa bagian yang belum lengkap dengan checkpoint sebelumnya. Status ini harus tetap terlihat setelah pembacaan pesan biasa berhasil.
- Untuk ekspor yang punya batas awal, hentikan paginasi ketika urutan respons terverifikasi menjamin halaman berikutnya sudah di luar rentang dan data waktu pesan terakhir cukup untuk mengambil keputusan. Jika masih ada halaman berikutnya dan metadata waktu atau urutannya belum meyakinkan, lanjutkan pemindaian.
- Saring thread lama sebelum pengambilan pesan berdasarkan metadata pesan terakhir yang sudah diverifikasi pada pencarian. Thread lama yang punya balasan baru atau statusnya belum pasti tetap masuk antrean. Simpan perubahan secara idempoten agar **Lanjutkan** dapat memakai hasil pencarian dan checkpoint pesan yang sudah ada.

**Kriteria lulus.** Fixture campuran melewati pembacaan riwayat thread yang terverifikasi di luar rentang, menyertakan balasan baru di thread lama, dan berhenti membuat permintaan halaman setelah batas yang terverifikasi. Kegagalan pencarian arsip tetap terlihat setelah tahap pesan, lalu berhasil dipulihkan lewat **Lanjutkan**. [Antrean awal](src/export/harvest.js#L91-L101) · [Pencarian dan checkpoint thread](src/export/harvest.js#L352-L422)

## 3. Percepat dan pulihkan unduhan media

- Gunakan daftar file dari langkah 1 untuk unduhan dan penyusunan ZIP. Pakai identitas media yang sudah tersedia untuk menghindari unduhan ganda. Jika satu pesan punya beberapa lampiran kedaluwarsa, bagikan satu permintaan pembaruan ke semua lampiran pesan itu, termasuk saat dua worker memprosesnya bersamaan.
- Teruskan sinyal batas baca dan gangguan yang dapat dicoba ulang ke runner. Media yang belum selesai tetap masuk antrean dan job menyimpan waktu lanjut jika kuota habis. Hasil unduhan yang sudah selesai dipakai lagi saat job melanjutkan.
- Periksa file lokal untuk item dalam cakupan yang tercatat `done`. Antrekan ulang file yang hilang dan catat hasil pemulihannya di laporan media.

**Kriteria lulus.** Beberapa lampiran kedaluwarsa dari satu pesan memerlukan satu pembacaan pesan untuk memperbarui tautan. Saat kuota habis, job mencatat `retryAt`, melanjutkan setelah kuota kembali, dan menyertakan file yang berhasil diunduh. Media yang hilang dari disk diunduh ulang saat sumber masih tersedia. [Pembaruan tautan](src/export/harvest.js#L534-L552) · [Unduhan media](src/media/media.js#L386-L463)

## 4. Tampilkan progres dan ukur hasilnya

- Tampilkan tahap yang sedang berjalan, jumlah percakapan selesai, dan pesan yang sudah dibaca di percakapan aktif. Jika runner menunggu kuota atau mencoba ulang, tampilkan alasannya dan waktu lanjut yang sudah diketahui.
- Jalankan skenario yang sama sebelum dan sesudah perubahan di Discord simulasi dengan pengaturan jeda yang sama. Catat jumlah permintaan pencarian thread, pembacaan riwayat, pembaruan tautan, volume unduhan, dan durasi tiap tahap. Bandingkan ID pesan dan hash file yang diharapkan dengan isi ZIP.
- Tambahkan regresi untuk respons pencarian yang gagal, metadata thread lama yang belum pasti, job yang berhenti lalu dilanjutkan, dan pemilihan server serta DM. Jalankan suite export yang sudah ada dan buka viewer hasil ZIP secara offline.

**Kriteria lulus.** Paket uji membuktikan turunnya jumlah permintaan untuk fixture dengan banyak thread dan lampiran lama. Pesan dan media yang diharapkan tetap lengkap. Dashboard menunjukkan kenaikan jumlah pesan meski penghitung percakapan sedang menunggu satu channel selesai. [Tes pipeline](test/integration/export-pipeline.test.js) · [Tes kuota dan pemulihan](test/integration/export-flags.test.js) · [Tes riwayat browser](test/e2e/export-history.e2e.mjs)

## Urutan penerapan

1. Bekukan rentang dan satukan pemilihan isi arsip, lalu tambahkan regresi untuk kedua perilaku tersebut.
2. Perbaiki checkpoint pencarian thread sebelum mengaktifkan penghentian paginasi dan penyaringan riwayat.
3. Terapkan penghematan dan pemulihan media dengan cakupan arsip yang sudah konsisten.
4. Verifikasi progres, bandingkan hasil pengukuran, dan uji kelanjutan checkpoint lama pada database simulasi. Terapkan ke instalasi lokal setelah job akun asli selesai.

## Hasil pembandingan di simulasi

Fixture yang sama memuat 51 thread, tiga lampiran, dan jeda baca simulasi yang sama. Pembanding memakai implementasi dari `HEAD` sebelum perbaikan. Angka waktu merupakan satu pengukuran lokal dengan Discord dan CDN simulasi.

| Ukuran | Sebelum | Sesudah |
|---|---:|---:|
| Permintaan pencarian thread | 4 | 4 |
| Pembacaan riwayat | 52 | 2 |
| Permintaan pembaruan tautan | 2 | 1 |
| Byte media diunduh | 4.033 | 33 |
| Durasi menyiapkan daftar | 449 ms | 236 ms |
| Durasi mencari thread | 116 ms | 116 ms |
| Durasi membaca riwayat | 1.644 ms | 324 ms |
| Durasi tahap media | 50 ms | 63 ms |
| Durasi menyusun ZIP | 39 ms | 47 ms |
| Pesan dalam ZIP | 2 | 2 |
| File media dalam ZIP | 3 | 2 |

Penghematan berasal dari melewati riwayat thread dengan metadata yang terverifikasi dan memilih media dari pesan dalam rentang. Pencarian tetap membaca seluruh halaman karena jaminan urutan lintas halaman Discord asli belum terverifikasi.

## Tindak lanjut audit 50 pesan terakhir pada 1 Desember 2026

Export akun asli menghasilkan 3.224 pesan. Dashboard memperkirakan 138 unduhan, sementara 1.387 file masih mengantre saat tahap media baru berjalan. Penghitung di dashboard sempat tertinggal 131 file. Dua lampiran gagal karena gangguan jaringan dan ZIP parsial tersebut belum bisa dilanjutkan khusus untuk unduhan media. [Hasil audit dan reproduksi](QA-EXPORT-ANOMALI.md#audit-mode-50-pesan-terakhir-pada-1-desember-2026)

### 1. Hitung estimasi media dari cakupan pesan yang sama dengan ZIP

- Gunakan pemilihan percakapan, rentang tanggal, dan batas pesan yang sama untuk estimasi dan arsip. Pada mode 50 pesan, periksa maksimal 50 pesan terbaru yang sudah tersimpan per percakapan. Gunakan `collectMessageMedia()` dan `mediaUrlKey()` agar lampiran, media terusan, dan aset yang dirujuk bersama terhitung sekali per URL yang sudah dinormalisasi. Kerjakan pembacaan lokal secara bertahap untuk arsip besar. [Pemilihan media](src/export/scope.js#L90)
- Tampilkan jumlah media yang diketahui, jumlah yang sudah tersedia di cache, dan perkiraan unduhan yang masih diperlukan. Gunakan ukuran yang diketahui untuk memperkirakan volume. Media dari riwayat yang belum dibaca tetap tampil sebagai perkiraan. Jika opsi media dimatikan, jumlah unduhan bernilai nol. Hitung estimasi dari database lokal. [Estimasi saat ini](src/export/harvest.js#L259)
- Catat waktu mulai dan selesai tahap pesan, media, dan penyusunan ZIP agar durasi tiap tahap bisa diukur. Tampilkan durasi unduhan atau penyusunan ZIP bila cukup data dari pengukuran lokal. Jika datanya belum memadai, beri label bahwa angka durasi yang ditampilkan hanya mencakup tahap baca Discord. Pertahankan kompatibilitas respons API untuk dashboard dan job lama.

**Kriteria lulus**

- Satu pesan dengan delapan lampiran yang sudah diketahui menghasilkan delapan referensi. Jika semua tersedia di cache, jumlah yang masih perlu diunduh bernilai nol. URL yang dirujuk dua pesan tetap dihitung sekali.
- Estimasi hanya menghitung media dari pesan dalam rentang atau batas jumlah pesan pada channel yang bisa diakses. Media yang diketahui terlalu besar ditampilkan sebagai dilewati. Arsip dengan opsi media mati memiliki antrean unduhan kosong.
- Pada fixture besar, laporkan hasil estimasi dan ukuran file yang sudah diketahui, lalu bandingkan dengan antrean aktual dan durasi setiap tahap. Label durasi mencerminkan tahap yang benar-benar dihitung.

### 2. Tampilkan progres media selama unduhan berjalan

- Ambil hitungan awal sesudah antrean media disiapkan. Perbarui progres ketika perubahan status file sudah tersimpan, lalu gabungkan pembaruan memakai pembatas frekuensi progres yang sudah ada. Baca ulang jumlah akhir dari database saat tahap selesai, dibatalkan, atau dilanjutkan. [Worker media](src/media/media.js#L389) · [Pembaruan progres](src/export/harvest.js#L690)
- Tampilkan file yang selesai, tersisa, gagal, dan dilewati karena ukuran atau akses. File yang masih berjalan tetap dihitung belum selesai. Setelah dashboard tersambung ulang, ambil kembali progres job yang tersimpan.

**Kriteria lulus**

- Tahan satu respons CDN simulasi selama lebih dari 10 detik sementara file lain selesai. Dashboard menampilkan file yang sudah selesai dalam lima detik pada koneksi lokal, meski kelompok unduhan masih berjalan.
- Setelah batal, restart, atau lanjut, hitungan cocok dengan status di PostgreSQL dan setiap file terhitung sekali. Jumlah akhir cocok dengan rincian arsip.

### 3. Tambahkan percobaan ulang media untuk ZIP parsial

- Tambahkan **Coba lagi media** saat ada file yang gagal karena gangguan sementara seperti `network`, `timeout`, atau HTTP 5xx. Gunakan endpoint resume dan antrean export yang sudah ada, dengan pilihan untuk mulai dari tahap media. Backend menghitung kelayakan berdasarkan file dalam `export_job_media`. Tombol **Lanjutkan** menangani riwayat atau daftar thread yang belum selesai. [Endpoint resume](src/http/routes.js#L430) · [Pemilihan tahap](src/export/runner.js#L196)
- Satu klik memberi satu percobaan tambahan per file yang memenuhi syarat. Gunakan batas yang sudah ada, maksimal tiga percobaan per file. File yang sudah tersimpan, melebihi batas ukuran, diblokir, atau gagal permanen seperti embed HTTP 400 atau 404 dilewati. Jika media sudah pulih di cache sebelum job dilanjutkan, pakai file tersebut saat menyusun ZIP pengganti.
- Gunakan daftar pesan yang sudah dibekukan untuk job itu. Dalam satu transaksi, periksa status job dan antrean sebelum membuka kembali media yang dipilih. ZIP sebelumnya tetap bisa diunduh selama percobaan berlangsung dan diganti setelah ZIP baru berhasil ditulis serta metadata diperbarui. [Persiapan media sesuai cakupan](src/export/scope.js#L90) · [Publikasi ZIP](src/export/runner.js#L341)

**Kriteria lulus**

- Dua file dengan kegagalan jaringan dapat pulih lewat satu klik. Job mulai di tahap media dan arsip pengganti memuat ID pesan yang sama serta dua file tambahan. Antrean percobaan ulang mengecualikan file terlalu besar atau terblokir.
- Klik ganda hanya membuat satu percobaan. Pembatalan, restart, dan kegagalan penyusunan ZIP tetap menyisakan unduhan ZIP sebelumnya. Setelah retry berhasil, indikator parsial sesuai dengan file yang masih belum lengkap.

### 4. Verifikasi tujuh selisih pesan dari cache

- Cocokkan ID dan urutan pesan yang hilang dengan batas 50, checkpoint, serta respons awal dan lanjutan yang diterima. Bandingkan hanya dalam percakapan yang diizinkan dan catat ID, jumlah, serta waktu. Perhatikan pesan yang sudah dihapus atau tidak lagi bisa dibaca ketika job dijalankan.
- Gunakan Discord simulasi untuk respons awal 10 pesan, halaman berikutnya yang tumpang tindih, pesan yang dihapus, dan proses lanjut dari checkpoint. Ubah logika pembacaan setelah ada skenario yang membuktikan bahwa Discord mengembalikan pesan yang kemudian dilewatkan Solo. [Pembacaan riwayat](src/export/browser-history.js#L118)

**Kriteria lulus**

- Uji menghasilkan 50 ID terbaru yang unik jika tersedia dan seluruh ID jika riwayat yang bisa diakses lebih pendek. Untuk tujuh selisih akun asli, catat mana yang terverifikasi dan mana yang masih belum dapat disimpulkan.

### Urutan dan QA rilis

1. Perbaiki estimasi dan ukur durasi per tahap dengan fixture biasa serta fixture bermedia besar. Lanjutkan dengan progres unduhan selama file lambat masih berjalan.
2. Tambahkan percobaan ulang media memakai penghitung dan cakupan yang sudah diperbaiki. Uji klik ganda, batas percobaan, pembatalan, restart, dan ketersediaan ZIP sebelumnya.
3. Reproduksi selisih pesan dan jalankan regresi export untuk mode 50 pesan, 7 hari, dan rentang tanggal, termasuk filter akses, jeda kuota, dan viewer offline. Cocokkan ID pesan, jumlah file, serta SHA-256 arsip dengan hasil job.
4. Terapkan ke instalasi lokal saat antrean aman untuk restart. Lakukan QA dengan Discord simulasi. Pengukuran ulang memakai akun asli mengikuti cakupan export yang diminta pengguna.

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

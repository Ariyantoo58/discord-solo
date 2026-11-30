# Temuan ekspor 7 hari dengan akun asli

Pada 30 November 2026, ekspor `cdcbc769` dimulai pukul 08.02 WIB untuk 7 server dan 31 DM, dengan media aktif. Solo mencatat 2.366 percakapan, termasuk 1.951 thread. Satu server menyumbang 1.557 thread. Pada checkpoint 18.45.44 WIB, job masih **Mengambil pesan** dengan 2.015 percakapan diproses dan 2.509 pesan diambil. Pemeriksaan memakai checkpoint PostgreSQL dan log aplikasi. [Log lokal](runtime/discord-solo-preview/restore-20261130-075556-stdout.log)

## Thread lama ikut dibaca pada ekspor dengan batas tanggal

**Cara mengulang.** Di Discord simulasi, buat satu thread yang seluruh pesannya lebih tua dari 7 hari dan satu thread lama yang mendapat balasan dalam 7 hari terakhir. Sinkronkan keduanya ke database. Pilih **Beberapa hari terakhir**, isi 7 hari, lalu jalankan ekspor. Periksa permintaan riwayat dan pesan dalam arsip.

**Hasil yang diharapkan.** Lewati pembacaan riwayat saat metadata yang terverifikasi menunjukkan seluruh pesan thread berada sebelum tanggal awal. Thread lama yang punya balasan dalam rentang tetap diproses.

**Hasil pengamatan.** Pada akun asli, 1.606 thread telah dibaca hingga checkpoint sebelum tanggal awal tanpa menambah satu pun pesan ke rentang ekspor. Metadata pesan terakhir untuk thread tersebut sudah tersedia sebelum job dimulai dan juga berada sebelum tanggal awal. `planCursors()` memasukkan seluruh thread yang sudah tersimpan sebagai `pending`. Penyaringan tanggal saat pencarian thread berlaku untuk hasil pencarian dan tidak mengeluarkan thread yang sudah telanjur masuk antrean. Pembacaan tambahan memperpanjang job karena setiap permintaan mengikuti jeda baca Solo. [Antrean awal thread](src/export/harvest.js#L91-L97) · [Penyaringan hasil pencarian](src/export/harvest.js#L385-L405)

## Lampiran di luar rentang dapat ikut masuk ZIP

**Cara mengulang.** Dengan Discord simulasi, simpan dua pesan dengan lampiran berbeda di channel yang sama. Letakkan satu pesan di dalam rentang ekspor dan satu sebelum tanggal awal. Jalankan ekspor dengan media aktif. Cocokkan JSON pesan dan hash file di folder `media/` dalam ZIP, termasuk saat lampiran lama sudah tersimpan lokal.

**Hasil yang diharapkan.** Ekspor dengan batas tanggal menyertakan lampiran yang dirujuk oleh pesan dalam rentang tersebut. Lampiran yang hanya dirujuk oleh pesan di luar rentang dikecualikan dari unduhan job dan isi ZIP.

**Hasil pengamatan.** Pada 18.46 WIB, ada 689 lampiran berstatus `pending` yang ID pesan asalnya berada di luar batas tanggal dan channel-nya termasuk dalam job. Tahap unduhan memilih baris media berdasarkan channel tanpa filter tanggal pesan. Tahap penyusunan ZIP juga memilih file berdasarkan channel, lalu menambahkan file yang tersedia di disk. Akibatnya, lampiran di luar rentang dapat ikut diunduh dan masuk ZIP jika filenya tersedia. Perilaku pemilihan file dikonfirmasi dari kode dan data antrean. Isi ZIP akun asli belum diverifikasi karena job masih mengambil pesan saat pemeriksaan. [Pemilihan unduhan](src/media/media.js#L386-L393) · [Pemilihan file arsip](src/export/build.js#L47-L63) · [Penambahan file ke ZIP](src/export/build.js#L370-L372)

## Investigasi lanjutan pada 30 November 2026

Lima temuan berikut direproduksi dengan job dan ZIP sintetis, memakai database PostgreSQL terpisah, respons Discord simulasi, dan CDN lokal. Pada 19.02 WIB, job akun asli masih **Mengambil pesan**, dengan 2.064 percakapan diproses dan 3.753 pesan diambil. Angka akun asli di bawah berasal dari pemeriksaan baca-saja terhadap database dan penyimpanan lokal.

### Kegagalan pencarian thread hilang dari laporan ZIP

**Cara mengulang.** Jalankan ekspor riwayat dengan channel teks yang riwayat pesannya bisa dibaca. Simulasikan pencarian thread aktif yang sukses dan pencarian thread arsip yang mengembalikan HTTP 400.

**Hasil yang diharapkan.** Pencarian yang gagal tetap tercatat sebagai riwayat thread yang belum lengkap. Job atau arsip menampilkan kegagalan dan memberi jalan untuk mengulang pencarian tersebut.

**Hasil pengujian.** Sesudah pencarian, checkpoint menyimpan `threads_http_400` dan `threads_listed=false`. Saat riwayat pesan channel berhasil dibaca, kode menghapus error pencarian. Job berakhir `done`, `json/channels.json` mencatat channel sebagai `done` dengan `error=null`, dan runner menolak kelanjutan untuk job yang sudah selesai tersebut. Thread arsip yang belum ditemukan bisa terlewat tanpa laporan di ZIP. [Pencatatan error thread](src/export/harvest.js#L380-L417) · [Penyimpanan hasil riwayat](src/export/harvest.js#L488-L496) · [Status yang bisa dilanjutkan](src/export/runner.js#L188-L200)

### Batas baca saat memperbarui tautan media membuat file gagal permanen untuk job itu

**Cara mengulang.** Antrekan lampiran dengan tautan bertanda tangan yang sudah kedaluwarsa, buat CDN mengembalikan HTTP 403, dan isi kuota baca sebelum tahap media memanggil Discord untuk memperbarui tautan.

**Hasil yang diharapkan.** Saat pembaca mengembalikan `read_budget`, lampiran tetap `pending` dan job mencatat waktu lanjut otomatis setelah kuota tersedia.

**Hasil pengujian.** Pembaca mencapai batas baca saat pembaruan tautan. Downloader menangkap error tanpa meneruskannya ke runner, lalu menyimpan `failed` dengan alasan awal `http_403`. Job berakhir `done` dan `retryAt` tetap kosong. [Penanganan error pembaruan tautan](src/media/media.js#L424-L451) · [Jeda otomatis di runner](src/export/runner.js#L318-L325)

### Media berstatus selesai tidak dipulihkan saat file lokal hilang

**Cara mengulang.** Siapkan lampiran dalam rentang yang tercatat `done` di database, dengan file lokal hilang dan tautan CDN masih bisa diunduh. Jalankan ekspor dengan media aktif.

**Hasil yang diharapkan.** Ekspor memeriksa ketersediaan file dan mencoba mengunduh ulang media yang hilang. Status database mencerminkan hasil pemeriksaan dan pemulihan.

**Hasil pengujian.** Lampiran tetap `done` di database. CDN simulasi menerima nol permintaan dan ZIP selesai tanpa file atau tautan lokal untuk lampiran itu. Pada job akun asli, 39 file avatar berbeda yang dirujuk oleh media dalam rentang tercatat `done` tetapi hilang dari disk saat dicek. [Unduhan terbatas pada status `pending`](src/media/media.js#L386-L393) · [Pemeriksaan file saat penyusunan ZIP](src/export/build.js#L59-L66)

### ZIP menyertakan profil dari pesan di luar rentang

**Cara mengulang.** Simpan pesan lama dan pesan baru dari dua penulis berbeda di channel yang sama. Pilih rentang yang hanya mencakup pesan baru. Gunakan penulis lama yang bukan teman, peserta DM, atau akun pemilik agar satu-satunya sumber profilnya adalah pesan lama.

**Hasil yang diharapkan.** Daftar profil yang berasal dari pesan mengikuti rentang tanggal yang sama dengan pesan di arsip.

**Hasil pengujian.** Pesan lama dikecualikan dari JSON riwayat, tetapi profil penulisnya ikut masuk `json/users.json`. Query daftar profil memeriksa ID channel dan melewati batas tanggal yang dipakai query pesan. Pada snapshot job akun asli pukul 19.00 WIB, 980 profil dari luar rentang memenuhi query tersebut melalui pesan, mention, atau penulis pesan rujukan, tanpa referensi dari pesan dalam rentang, daftar hubungan, peserta DM, atau akun pemilik. [Batas pada query pesan](src/export/build.js#L116-L122) · [Query profil](src/export/build.js#L129-L143) · [Penulisan profil](src/export/build.js#L321)

### Rentang 7 hari melebar selama pencarian thread

**Cara mengulang.** Buat job **Beberapa hari terakhir** dengan nilai 7 hari. Tunda masuk ke tahap pengambilan pesan dan masukkan satu pesan baru setelah job dibuat, sebelum tahap tersebut dimulai. Periksa pesan dan tanggal efektif di ZIP.

**Hasil yang diharapkan.** Batas awal dan akhir untuk ekspor relatif ditetapkan pada waktu yang sama. ZIP mencatat kedua batas waktu yang benar-benar dipakai.

**Hasil pengujian.** Pada ZIP simulasi, pesan yang muncul setelah job dibuat ikut masuk. Metadata ekspor hanya menyimpan batas awal dan `to=null`. Solo menghitung `from` ketika job dibuat dan mengisi `historyUntil` saat tahap **Mengambil pesan** dimulai. Pada akun asli, jarak dari pembuatan job ke batas akhir efektif adalah 1 jam 42 menit 42 detik. Saat dicek, ada 198 pesan dalam database yang berada di antara kedua waktu itu pada percakapan job. [Perhitungan tanggal awal](src/export/runner.js#L44-L55) · [Penetapan batas akhir](src/export/runner.js#L277-L281) · [Metadata ZIP](src/export/build.js#L249-L259)

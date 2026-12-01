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

## Audit mode 50 pesan terakhir pada 1 Desember 2026

Job `172ccd48` berjalan pukul 07.46.25–09.10.10 WIB. SHA-256, isi JSONL, dan jumlah file di ZIP cocok dengan metadata. Arsip berisi 3.224 pesan dari 317 percakapan. Sebanyak 44 percakapan berisi tepat 50 pesan dan 33 tidak berisi pesan. Satu percakapan yang ditolak aksesnya dikeluarkan. Tahap media memakan waktu sekitar 23 menit dan menghasilkan 2.032 file unik di ZIP.

### Perkiraan unduhan mode 50 pesan mengabaikan media yang sudah diketahui

Dashboard memperkirakan 138 unduhan. Saat tahap media baru berjalan, 1.387 referensi masih menunggu diproses dari total 2.067 referensi, termasuk yang sudah tersedia atau melewati batas ukuran. Perkiraan ulang setelah job selesai masih melaporkan `media.known=0`. Mode `latest` menghitung estimasi media dengan mengalikan perkiraan pesan dengan 5 persen. Perkiraan durasi juga hanya memasukkan pembacaan Discord, waktu membuka percakapan, dan jeda antarpembacaan.

Pada PostgreSQL terpisah, satu DM sintetis dengan delapan lampiran menghasilkan delapan referensi pada antrean. `estimateExport()` tetap mengembalikan `media.known=0` dan `media.likely=0`. Estimasi seharusnya memasukkan media yang sudah diketahui dalam cakupan dan menunjukkan ketidakpastian untuk media yang belum diketahui. [Perkiraan media dan durasi](src/export/harvest.js#L260-L310)

### Penghitung media tertinggal saat satu kelompok unduhan masih berjalan

Pukul 09.03.58 WIB, progres yang ditampilkan dashboard masih mencatat 1.771 unduhan selesai. Antrean di PostgreSQL sudah mencatat 1.902, selisih 131 file. Penghitung diperbarui setelah satu kelompok yang berisi hingga 200 file selesai, sehingga satu file lambat bisa menahan pembaruan selama beberapa menit. [Pembaruan progres media](src/export/harvest.js#L690-L722)

### ZIP parsial karena media saja belum bisa dilanjutkan

Sembilan media gagal pada job ini. Tujuh berasal dari pratinjau embed dengan HTTP 400 atau 404 dan dua lampiran gagal karena gangguan jaringan. Kedua lampiran masih dalam masa berlaku tautannya saat gagal dan masing-masing tercatat satu percobaan. Delapan file lain melewati batas ukuran.

Pada job sintetis yang berakhir dengan ZIP parsial dan satu lampiran berstatus `failed` karena `network`, `resume()` mengembalikan `false`. Status lampiran dan jumlah percobaan tetap sama. Jalur **Lanjutkan** untuk ZIP selesai saat ini memeriksa kegagalan riwayat dan daftar thread. [Pemilihan tahap resume](src/export/runner.js#L196-L224) · [Tombol Lanjutkan](web/src/pages/Export.tsx#L145-L150)

### Selisih arsip dengan cache pesan perlu verifikasi lebih lanjut

Dalam lima percakapan, ada tujuh pesan yang sudah tercatat di database sebelum job dimulai dan tidak masuk ZIP. Enam berada di antara ID tertua dan terbaru yang diarsipkan. Satu lebih tua dari pesan tertua yang diarsipkan pada thread yang berisi tiga pesan. Cache lokal belum mencatat penghapusan untuk ketujuh pesan tersebut. Ketersediaannya saat Discord merespons pembacaan export belum terverifikasi, sehingga selisih ini belum cukup untuk menyimpulkan ada pesan yang terlewat karena bug.

Audit ulang terhadap ID beku dan checkpoint job menemukan 12 selisih tambahan dengan tanda penghapusan di cache. Tabel berikut mencatat tujuh selisih tanpa tanda tersebut. Waktu pesan memakai WIB dan tahun 2026. Tabel menampilkan empat digit akhir ID. [ID lengkap di catatan audit lokal](runtime/qa-ari-2026-12-01/export-cache-audit-ids.md)

| ID percakapan | ID pesan | Waktu pesan | Pesan dalam ZIP | Checkpoint tertua | Posisi terhadap arsip |
| --- | --- | --- | ---: | --- | --- |
| `?2016` | `?1002` | 30 Nov 11.42.14 | 50 | `?3066` | Di dalam batas |
| `?2016` | `?2315` | 30 Nov 15.29.32 | 50 | `?3066` | Di dalam batas |
| `?9504` | `?6144` | 30 Nov 21.23.19 | 50 | `?4759` | Di dalam batas |
| `?7312` | `?5981` | 25 Nov 02.23.07 | 6 | `?4035` | Di dalam batas |
| `?7312` | `?1750` | 28 Nov 11.59.39 | 6 | `?4035` | Di dalam batas |
| `?3231` | `?6270` | 30 Nov 20.49.55 | 50 | `?9838` | Di dalam batas |
| `?4799` | `?4799` | 26 Okt 05.25.21 | 3 | `?6768` | Di bawah batas, ID sama dengan ID thread |

## QA perbaikan estimasi dan pemulihan media

- Fixture dengan 1.002 pesan menguji batas 50 pesan terbaru, batas 1.000 pesan channel teks server, dan rentang satu tanggal. Delapan lampiran unik berukuran total 960 B masuk estimasi sekali meski salah satu URL dirujuk ulang. Setelah kedelapan referensi tersedia di cache, kebutuhan unduh turun menjadi nol. Media terlalu besar dan media yang diblokir tercatat sebagai dilewati. [Uji cakupan estimasi](test/integration/export-pipeline.test.js)
- Pemeriksaan baca-saja terhadap cache akun asli setelah job selesai menghasilkan 2.097 referensi. Sebanyak 2.031 tersedia di cache, 51 masuk perkiraan unduhan dan 15 dilewati. Ukuran terukur untuk unduhan sekitar 281,5 MiB dan 16 ukuran belum diketahui. Pemeriksaan memakai cache setelah unduhan job sebelumnya selesai, dengan cakupan percakapan dan isi cache yang bisa berubah.
- Dashboard menampilkan unduhan yang selesai dalam 1,94 detik ketika respons CDN lain ditahan lebih dari 10 detik. Setelah halaman dimuat ulang, penghitung kembali membaca status tersimpan. Satu percobaan ulang menambahkan dua unduhan dan satu file yang sudah pulih dari cache. SHA-256 dan ID pesan cocok dengan hasil job dan ZIP sebelumnya masih bisa diunduh selama proses. [Uji browser dan CDN](test/e2e/export-history.e2e.mjs)
- Di Discord simulasi, respons awal 10 pesan dan halaman lanjutan yang mengulang ID batas tetap menghasilkan 50 ID terbaru yang unik. DM yang lebih pendek tetap lengkap. Resume sesudah pesan yang menjadi checkpoint dihapus juga menghasilkan ID sesuai rentang. Tujuh selisih dari akun asli masih belum terverifikasi karena respons Discord pada saat job tersebut tidak dicatat. [Uji browser dan checkpoint](test/e2e/export-history.e2e.mjs)
- Seluruh 156 uji backend, 17 skenario browser riwayat dan media, serta 33 skenario regresi browser lulus. Instalasi lokal dimuat ulang pukul 10.01 WIB setelah antrean kosong. Migrasi 009 diterapkan, Chrome terlihat di desktop, Discord tersambung kembali, dan ZIP lama masih tersedia serta memenuhi syarat untuk percobaan ulang media.

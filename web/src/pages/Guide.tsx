import { SectionHeading } from "../components/Ui";
import { t } from "../i18n";

export function GuidePage() {
	return (
		<div className="grid">
			<section className="card">
				<SectionHeading icon="guide" title={t("Quick start", "Mulai cepat")} />
				<ol className="guide-steps">
					<li>
						<strong>{t("Connect Discord.", "Hubungkan Discord.")}</strong>{t(" In ", " Di ")}
						<a href="#/akun">{t("Account", "Akun")}</a>
						{t(", select Connect Discord account and sign in through Solo's Chrome session. Use Sign in again if your session expires.", ", pilih Hubungkan akun Discord dan masuk melalui Chrome Solo. Pilih Login ulang jika sesi berakhir.")}
					</li>
					<li>
						<strong>{t("See incoming messages.", "Lihat pesan masuk.")}</strong>{t(" Open ", " Buka ")}
						<a href="#/live">Live</a>
						{t(". If monitoring is stopped, select Start monitoring in Account.", ". Jika pantauan berhenti, pilih Mulai pantau di Akun.")}
					</li>
					<li>
						<strong>{t("Save an archive.", "Simpan arsip.")}</strong>{t(" In ", " Di ")}
						<a href="#/export">Export</a>
						{t(", select Start export. The default saves up to 50 recent messages per DM or group DM. Under Export history, select Download ZIP, extract the files, and open ", ", pilih Mulai export. Bawaan menyimpan hingga 50 pesan terbaru per DM atau grup DM. Di Riwayat export, pilih Unduh ZIP, ekstrak filenya, lalu buka ")}
						<code>index.html</code>{t(" offline.", " secara offline.")}
					</li>
					<li>
						<strong>{t("Enable AI (optional).", "Aktifkan AI (opsional).")}</strong>
						{t(" Install Claude Code where Solo runs and sign in under ", " Instal Claude Code di komputer yang menjalankan Solo, lalu masuk melalui ")}
						<a href="#/akun-claude">{t("Claude Accounts", "Akun Claude")}</a>
						{t(". Choose and save the profile under ", ". Pilih dan simpan profil di ")}
						<a href="#/pengaturan">{t("Settings", "Pengaturan")}</a>{t(" → AI service. In ", " → Layanan AI. Di ")}
						<a href="#/live?watch=1">{t("Manage watched conversations", "Atur pantauan")}</a>
						{t(", select a conversation, enable Leads or a saved filter, then save.", ", pilih percakapan, aktifkan Leads atau filter yang sudah dibuat, lalu simpan.")}
					</li>
				</ol>
			</section>
			<section className="card">
				<SectionHeading icon="settings" title={t("Features", "Fitur")} />
				<dl className="guide-features">
					<div>
						<dt><a href="#/akun">{t("Account", "Akun")}</a></dt>
						<dd>{t("Check connection and storage, reconnect Discord, or start and stop monitoring.", "Periksa koneksi dan penyimpanan, hubungkan ulang Discord, atau mulai dan hentikan pantauan.")}</dd>
					</div>
					<div>
						<dt><a href="#/live">Live</a></dt>
						<dd>{t("Read incoming DMs, group DMs, and server messages, including threads and forum posts. Filter by source or watched conversations. Solo catches up after reconnecting within its read and storage limits.", "Baca DM, grup DM, dan pesan server, termasuk thread dan post forum. Filter menurut sumber atau percakapan yang dipantau. Solo menyusul pesan setelah tersambung kembali sesuai batas baca dan penyimpanan.")}</dd>
					</div>
					<div>
						<dt><a href="#/export">Export</a></dt>
						<dd>{t("Choose DMs or servers and select recent messages, a date range, or full history. The ZIP includes an offline viewer, raw message data, and optional attachments. Review the Export all estimate before confirming. Select Resume to retry an incomplete export.", "Pilih DM atau server, lalu pilih pesan terbaru, rentang tanggal, atau semua riwayat. ZIP berisi penampil offline, data pesan mentah, serta lampiran opsional. Tinjau perkiraan Export semua sebelum konfirmasi. Pilih Lanjutkan untuk mencoba ulang export yang belum lengkap.")}</dd>
					</div>
					<div>
						<dt><a href="#/leads">Leads</a></dt>
						<dd>{t("Claude reviews new messages in enabled conversations for work opportunities and gives approved leads a tier and reason.", "Claude menilai pesan baru di percakapan yang diaktifkan untuk mencari peluang kerja, lalu memberi tier dan alasan untuk lead yang lolos.")}</dd>
					</div>
					<div>
						<dt><a href="#/filter">{t("AI Filters", "Filter AI")}</a></dt>
						<dd>{t("Use Create filter to write a rule, assign it to conversations, and review matching new messages in Filter results.", "Gunakan Buat filter untuk menulis aturan, pasang di percakapan, lalu tinjau pesan baru yang cocok di Hasil filter.")}</dd>
					</div>
					<div>
						<dt><a href="#/akun-claude">{t("Claude Accounts", "Akun Claude")}</a></dt>
						<dd>{t("Add Claude profiles, check sign-in status, or sign in again when needed.", "Tambahkan profil Claude, periksa status login, atau masuk ulang bila perlu.")}</dd>
					</div>
					<div>
						<dt><a href="#/pengaturan">{t("Settings", "Pengaturan")}</a></dt>
						<dd>{t("Select the Claude profile for AI, configure large-server monitoring, or change your Solo password.", "Pilih profil Claude untuk AI, atur pantauan server besar, atau ganti password Solo.")}</dd>
					</div>
				</dl>
			</section>
		</div>
	);
}

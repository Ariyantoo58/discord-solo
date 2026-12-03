import { SectionHeading } from "../components/Ui";

export function GuidePage() {
	return (
		<div className="grid">
			<section className="card">
				<SectionHeading icon="guide" title={"Quick start"} />
				<ol className="guide-steps">
					<li>
						<strong>Connect Discord.</strong>{" In "}
						<a href="#/account">Account</a>
						, select Connect Discord account and sign in through Solo's Chrome session. Use Sign in again if your session expires.
					</li>
					<li>
						<strong>See incoming messages.</strong>{" Open "}
						<a href="#/live">Live</a>
						. If monitoring is stopped, select Start monitoring in Account.
					</li>
					<li>
						<strong>Save an archive.</strong>{" In "}
						<a href="#/export">Export</a>
						{", select Start export. The default saves up to 50 recent messages per DM or group DM. Under Export history, select Download ZIP and extract it. Open "}
						<code>index.html</code>{" inside the extracted folder to view the archive offline."}
					</li>
					<li>
						<strong>Enable AI (optional).</strong>
						{" Install Claude Code where Solo runs and sign in under "}
						<a href="#/claude-accounts">Claude Accounts</a>
						{". Choose and save the profile under "}
						<a href="#/settings">Settings</a>{" → AI service. In "}
						<a href="#/live?watch=1">Manage watched conversations</a>
						, select a conversation, enable Leads or a saved filter, then save.
					</li>
				</ol>
			</section>
			<section className="card">
				<SectionHeading icon="settings" title={"Features"} />
				<dl className="guide-features">
					<div>
						<dt><a href="#/account">Account</a></dt>
						<dd>Check connection and storage, reconnect Discord, or start and stop monitoring.</dd>
					</div>
					<div>
						<dt><a href="#/live">Live</a></dt>
						<dd>Read incoming DMs, group DMs, and server messages, including threads and forum posts. Filter by source or watched conversations. Solo catches up after reconnecting within its read and storage limits.</dd>
					</div>
					<div>
						<dt><a href="#/export">Export</a></dt>
						<dd>Choose DMs or servers and select recent messages, a date range, or full history. The ZIP includes an offline viewer, raw message data, and optional attachments. Review the Export all estimate before confirming. Select Resume to retry an incomplete export.</dd>
					</div>
					<div>
						<dt><a href="#/leads">Leads</a></dt>
						<dd>Claude reviews new messages in enabled conversations for work opportunities and gives approved leads a tier and reason.</dd>
					</div>
					<div>
						<dt><a href="#/filter">AI Filters</a></dt>
						<dd>Use Create filter to write a rule, assign it to conversations, and review matching new messages in Filter results.</dd>
					</div>
					<div>
						<dt><a href="#/claude-accounts">Claude Accounts</a></dt>
						<dd>Add Claude profiles, check sign-in status, or sign in again when needed.</dd>
					</div>
					<div>
						<dt><a href="#/settings">Settings</a></dt>
						<dd>Select the Claude profile for AI, configure large-server monitoring, or change your Solo password.</dd>
					</div>
				</dl>
			</section>
		</div>
	);
}

import { setLanguage, t, useLanguage } from "../i18n";
import type { ReactNode } from "react";

const paths = {
	solo: "M3 12h4l3-7 4 14 3-7h4",
	account: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
	live: "M2 12h5l3-7 4 14 3-7h5",
	export: "M12 3v12m-5-5 5 5 5-5 M4 16v4h16v-4",
	leads: "M4 7h16v13H4z M9 7V4h6v3 M4 12a20 20 0 0 0 16 0 M12 12v3",
	filter: "M3 5h18l-7 8v5l-4 2v-7z",
	settings: "M4 6h16 M4 12h16 M4 18h16 M8 4v4 M16 10v4 M10 16v4",
	guide: "M12 6c-2.5-2-5.5-2-9-2v14c3.5 0 6.5 0 9 2 2.5-2 5.5-2 9-2V4c-3.5 0-6.5 0-9 2v14",
	chat: "M20 11a7 7 0 0 1-7 7H8l-4 3v-8a8 8 0 0 1 8-8h1a7 7 0 0 1 7 6Z M8 11h8 M8 14h5",
	server: "M4 4h16v6H4z M4 14h16v6H4z M8 7h.01 M8 17h.01 M12 7h4 M12 17h4",
	storage: "M4 8a8 4 0 1 0 16 0 8 4 0 1 0-16 0Z M4 8v9a8 4 0 0 0 16 0V8 M4 12a8 4 0 0 0 16 0",
	clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M12 7v5l3 2",
	archive: "M4 8h16v12H4z M3 4h18v4H3z M10 12h4",
	lock: "M5 10h14v10H5z M8 10V7a4 4 0 1 1 8 0v3 M12 14v2",
	arrow: "M4 12h15m-6-6 6 6-6 6",
	external: "M13 5h6v6 M19 5l-8 8 M18 13v6H5V6h6",
	check: "m5 12 4 4L19 6",
	search: "M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z M14.5 14.5 20 20",
	chevron: "m9 6 6 6-6 6",
	paperclip: "m8 13 7-7a3 3 0 1 1 4 4l-9 9a5 5 0 1 1-7-7l8-8",
	alert: "m12 3 10 17H2z M12 9v4 M12 16h.01",
	menu: "M4 6h16M4 12h16M4 18h16",
	close: "m6 6 12 12M18 6 6 18",
	plus: "M12 5v14M5 12h14",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name }: { name: IconName }) {
	return (
		<svg className="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d={paths[name]} />
		</svg>
	);
}

export function BrandMark() {
	return <span className="brand-mark"><Icon name="solo" /></span>;
}

export function LanguagePicker() {
	const language = useLanguage();
	return (
		<label className="language-picker">
			<span>{t("Language", "Bahasa")}</span>
			<select value={language} onChange={(event) => setLanguage(event.target.value === "id" ? "id" : "en")}>
				<option value="en" lang="en">English</option>
				<option value="id" lang="id">Bahasa Indonesia</option>
			</select>
		</label>
	);
}

export function SectionHeading({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
	return (
		<div className="section-heading">
			<span className="icon-tile"><Icon name={icon} /></span>
			<div>
				<h2>{title}</h2>
				{children && <p>{children}</p>}
			</div>
		</div>
	);
}

export function EmptyState({ icon, title, children, action }: { icon: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
	return (
		<div className="empty-state">
			<span className="icon-tile"><Icon name={icon} /></span>
			<p className="strong">{title}</p>
			{children && <p className="muted small">{children}</p>}
			{action && <div className="empty-action">{action}</div>}
		</div>
	);
}

import { useSyncExternalStore } from "react";

export type Language = "en" | "id";
export type LocalizedMessage = Readonly<Record<Language, string>>;
export type UiText = string | LocalizedMessage;

const storageKey = "discord-solo.language";

function readLanguage(): Language {
	try {
		return localStorage.getItem(storageKey) === "id" ? "id" : "en";
	} catch {
		return "en";
	}
}

let language = readLanguage();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useLanguage() {
	return useSyncExternalStore(subscribe, () => language);
}

export function setLanguage(next: Language) {
	language = next;
	try {
		localStorage.setItem(storageKey, next);
	} catch {
		// Keep the selection for the current session when storage is unavailable.
	}
	for (const listener of listeners) listener();
}

export function locale() {
	return language === "id" ? "id-ID" : "en-US";
}

function interpolate(value: string, args: readonly unknown[]) {
	return args.length ? value.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])) : value;
}

export function t(en: string, id: string, ...args: unknown[]) {
	return interpolate(language === "id" ? id : en, args);
}

export function message(en: string, id: string, ...args: unknown[]): LocalizedMessage {
	return { en: interpolate(en, args), id: interpolate(id, args) };
}

export function text(value: UiText | null | undefined): string {
	return typeof value === "string" ? value : value?.[language] ?? "";
}

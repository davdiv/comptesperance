/** Same-origin path from a `return_to` form value, or the fallback. */
export function safeReturnPath(value: FormDataEntryValue | null, url: URL, fallback = '/'): string {
	try {
		const target = new URL(String(value ?? fallback), url.origin);
		return target.origin === url.origin ? target.pathname + target.search : fallback;
	} catch {
		return fallback;
	}
}

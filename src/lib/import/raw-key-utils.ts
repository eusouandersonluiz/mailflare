export const IMPORT_RAW_PREFIX = "imports/";

/**
 * The bucket key of an imported message's .eml, derived from what identifies the message, so an
 * import that is killed and sent again writes the same object instead of leaving a second one behind.
 * Rows imported before this keep their `imports/<message id>.eml` keys.
 */
export async function importRawKey(mailboxId: string, providerMessageId: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${mailboxId}\0${providerMessageId}`));
	let hex = "";
	for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
	return `${IMPORT_RAW_PREFIX}${hex}.eml`;
}

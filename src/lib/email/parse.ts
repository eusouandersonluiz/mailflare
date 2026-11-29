import PostalMime from "postal-mime";
import { formatPostalAddress, formatPostalAddressList } from "@/lib/email/address";
import { parseMessageIdList } from "@/lib/email/threading";
import { MIME_LIMITS, mimePreflightCheck, type MimeLimitCode } from "@/lib/email/mime-preflight";
import { normalizeAttachmentContent } from "@/lib/email/attachments";
import { getLatestEmailContent, htmlToReadableText } from "@/lib/email/reply-content-utils";
import type { AttachmentContent } from "@/lib/email/attachment-types";

export type ParsedEmail = {
	subject: string | null;
	text: string | null;
	html: string | null;
	messageId: string | null;
	fromAddr: string | null;
	/** Full To header, comma-joined. */
	toAddr: string | null;
	/** Full Cc header, comma-joined. */
	ccAddr: string | null;
	/** Full Bcc header, comma-joined. Only present on mail composed locally, never on delivered mail. */
	bccAddr: string | null;
	/** Full Reply-To header, comma-joined. */
	replyTo: string | null;
	inReplyTo: string | null;
	references: string[];
	date: Date | null;
	attachments: AttachmentContent[];
};

/** Mail that can never parse within bounds; retrying it only repeats the work. */
export class MimeLimitError extends Error {
	/** Which preflight limit was hit; null for limits postal-mime reports itself. */
	readonly code: MimeLimitCode | null;
	constructor(message: string, code: MimeLimitCode | null = null) {
		super(message);
		this.code = code;
	}
}

/** True for the one limit an import may work around by storing a truncated message (`src/lib/import/truncated-message.ts`). */
export function isTooManyTextLinesError(error: unknown): boolean {
	return error instanceof MimeLimitError && error.code === "too_many_text_lines";
}

const POSTAL_MIME_LIMIT_CODES = new Set(["EMAXNESTINGDEPTH", "EMAXHEADERSIZE", "EMAXPARTCOUNT", "EMAXFORWARDEDADDRESSES"]);

export async function parseRawMime(raw: ArrayBuffer): Promise<ParsedEmail> {
	// Every caller (inbound, import, JMAP) gets the cheap structural check before any decode.
	const violation = mimePreflightCheck(raw);
	if (violation) throw new MimeLimitError(violation.message, violation.code);
	return toParsedEmail(await parseBounded(raw));
}

/**
 * Parses only the top-level header block (subject, addresses, date, ids): no body, text or attachments.
 * The block is capped at the preflight's 64 KiB, so the cost does not depend on the message size.
 */
export async function parseMimeHeaders(raw: ArrayBuffer | Uint8Array): Promise<ParsedEmail> {
	const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	const header = bytes.subarray(0, Math.min(findHeaderEnd(bytes), MIME_LIMITS.maxHeaderBytes));
	// Content headers are dropped so a multipart or encoded top level is not applied to the empty body.
	const kept: string[] = [];
	let skipping = false;
	for (const line of new TextDecoder("latin1").decode(header).split(/\r?\n/)) {
		if (/^[ \t]/.test(line)) {
			if (!skipping) kept.push(line);
			continue;
		}
		skipping = /^content-(type|transfer-encoding|disposition)\s*:/i.test(line);
		if (!skipping && line) kept.push(line);
	}
	const headerOnly = Uint8Array.from(`${kept.join("\r\n")}\r\n\r\n`, (char) => char.charCodeAt(0));
	return { ...toParsedEmail(await parseBounded(headerOnly.buffer as ArrayBuffer)), text: null, html: null, attachments: [] };
}

/** Offset of the blank line ending the top-level header block (the whole input when there is none). */
export function findHeaderEnd(bytes: Uint8Array, from = 0): number {
	let lineStart = from;
	while (lineStart < bytes.length) {
		let lineEnd = bytes.indexOf(10, lineStart);
		if (lineEnd === -1) lineEnd = bytes.length;
		if (lineEnd === lineStart || (lineEnd === lineStart + 1 && bytes[lineStart] === 13)) return lineStart;
		lineStart = lineEnd + 1;
	}
	return bytes.length;
}

async function parseBounded(raw: ArrayBuffer): Promise<Awaited<ReturnType<typeof PostalMime.parse>>> {
	// forceRfc822Attachments keeps postal-mime from re-parsing inline message/rfc822 with fresh
	// options, which would reset the nesting cap at every level.
	try {
		return await PostalMime.parse(raw, {
			maxNestingDepth: MIME_LIMITS.maxNestingDepth,
			maxHeadersSize: MIME_LIMITS.maxParsedHeaderBytes,
			forceRfc822Attachments: true,
		});
	} catch (error) {
		// postal-mime 4 reports its own limits by code; those messages can never parse, so retrying is pointless.
		const code = (error as { code?: unknown } | null)?.code;
		if (typeof code === "string" && POSTAL_MIME_LIMIT_CODES.has(code)) throw new MimeLimitError(`Message rejected: ${code}.`);
		throw error;
	}
}

function toParsedEmail(email: Awaited<ReturnType<typeof PostalMime.parse>>): ParsedEmail {
	const date = email.date ? new Date(email.date) : null;
	return {
		subject: email.subject ?? null,
		text: email.text ?? null,
		html: email.html ?? null,
		messageId: email.messageId ?? null,
		fromAddr: formatPostalAddress(email.from, null),
		toAddr: formatPostalAddressList(email.to, null),
		ccAddr: formatPostalAddressList(email.cc, null),
		bccAddr: formatPostalAddressList(email.bcc, null),
		replyTo: formatPostalAddressList(email.replyTo, null),
		// The header may list several ids; keep the last one (the closest parent).
		inReplyTo: parseMessageIdList(email.inReplyTo).at(-1) ?? null,
		references: parseMessageIdList(email.references),
		date: date && !Number.isNaN(date.getTime()) ? date : null,
		attachments: email.attachments.map((attachment, index) => ({
			filename: attachment.filename ?? `attachment-${index + 1}`,
			type: attachment.mimeType || "application/octet-stream",
			content: normalizeAttachmentContent(attachment.content, attachment.encoding),
			disposition: attachment.disposition === "inline" ? "inline" : "attachment",
			contentId: attachment.contentId ?? null,
		})),
	};
}

// The snippet only needs the head of the body; bounding the input bounds the work.
const SNIPPET_SOURCE_CHARS = 20_000;

export function buildSnippet(text: string | null, html: string | null, max = 200): string {
	const raw = (text?.trim() || htmlToReadableText(html, true)).slice(0, SNIPPET_SOURCE_CHARS);
	let source: string;
	try {
		source = getLatestEmailContent(raw);
	} catch {
		source = raw;
	}
	return source.replace(/\s+/g, " ").trim().slice(0, max);
}

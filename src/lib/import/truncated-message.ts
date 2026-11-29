import { findHeaderEnd, parseMimeHeaders, type ParsedEmail } from "@/lib/email/parse";
import { htmlToReadableText } from "@/lib/email/reply-content-utils";

/**
 * An imported message with more text lines than the parser can take inside a Worker's heap is kept
 * anyway: its untouched .eml goes to the bucket like any import, and the row gets the headers plus the
 * head of its text. There is no column for the state, so the marker in the body and snippet is the flag.
 * Attachments of such a message are not extracted; they are still in the .eml ("Show original").
 */
export const TRUNCATED_IMPORT_MARKER = "[Mensagem truncada: original completo no .eml bruto]";
export const TRUNCATED_IMPORT_TEXT_BYTES = 64 * 1024;
/** How far into the body the first text part is looked for. */
const PART_SEARCH_BYTES = 1024 * 1024;
const PART_HEADER_BYTES = 16 * 1024;

type PartInfo = { type: string; charset: string; encoding: string; boundary: string | null; attachment: boolean };

const latin1 = new TextDecoder("latin1");

/** Headers from the header block only, and a truncated text body starting with the marker. Never runs the full MIME parser. */
export async function parseTruncatedImport(raw: ArrayBuffer | Uint8Array): Promise<ParsedEmail> {
	const headers = await parseMimeHeaders(raw);
	const text = extractLeadingText(raw);
	return { ...headers, text: text ? `${TRUNCATED_IMPORT_MARKER}\n\n${text}` : TRUNCATED_IMPORT_MARKER, html: null, attachments: [] };
}

export function isTruncatedImportText(text: string | null | undefined): boolean {
	return text?.startsWith(TRUNCATED_IMPORT_MARKER) ?? false;
}

/**
 * Best effort: the first `TRUNCATED_IMPORT_TEXT_BYTES` of the first text/plain part (else the first
 * text/html part, as text), decoded by its transfer encoding and charset. Linear in the bytes it looks at.
 */
export function extractLeadingText(raw: ArrayBuffer | Uint8Array): string | null {
	const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	const top = readPartHeaders(bytes, 0);
	if (!top.info.type.startsWith("multipart/")) return readTextPart(bytes, top.info, top.bodyStart, new Set());

	const boundaries = new Set<string>();
	if (top.info.boundary) boundaries.add(top.info.boundary);
	const limit = Math.min(bytes.length, top.bodyStart + PART_SEARCH_BYTES);
	let html: string | null = null;
	let lineStart = top.bodyStart;
	while (lineStart < limit) {
		let lineEnd = bytes.indexOf(10, lineStart);
		if (lineEnd === -1) lineEnd = bytes.length;
		if (boundaryKind(bytes, lineStart, lineEnd, boundaries) === "open") {
			const part = readPartHeaders(bytes, lineEnd + 1);
			if (part.info.boundary) boundaries.add(part.info.boundary);
			if (!part.info.attachment && part.info.type === "text/plain") {
				const text = readTextPart(bytes, part.info, part.bodyStart, boundaries);
				if (text) return text;
			} else if (!part.info.attachment && part.info.type === "text/html" && html === null) {
				html = readTextPart(bytes, part.info, part.bodyStart, boundaries);
			}
			lineStart = Math.max(part.bodyStart, lineEnd + 1);
			continue;
		}
		lineStart = lineEnd + 1;
	}
	return html;
}

function readPartHeaders(bytes: Uint8Array, start: number): { info: PartInfo; bodyStart: number } {
	const end = findHeaderEnd(bytes, start);
	const block = latin1.decode(bytes.subarray(start, Math.min(end, start + PART_HEADER_BYTES))).replace(/\r?\n[ \t]+/g, " ");
	const info: PartInfo = { type: "text/plain", charset: "utf-8", encoding: "", boundary: null, attachment: false };
	for (const line of block.split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon < 1) continue;
		const name = line.slice(0, colon).trim().toLowerCase();
		const value = line.slice(colon + 1).trim();
		if (name === "content-type") {
			info.type = value.split(";")[0].trim().toLowerCase() || "text/plain";
			info.charset = headerParam(value, "charset") || "utf-8";
			info.boundary = headerParam(value, "boundary");
		} else if (name === "content-transfer-encoding") {
			info.encoding = value.toLowerCase();
		} else if (name === "content-disposition") {
			info.attachment = value.toLowerCase().startsWith("attachment");
		}
	}
	// Step over the blank line (LF or CRLF) that ended the block.
	let bodyStart = end;
	if (bytes[bodyStart] === 13) bodyStart += 1;
	if (bytes[bodyStart] === 10) bodyStart += 1;
	return { info, bodyStart: Math.min(bodyStart, bytes.length) };
}

function headerParam(value: string, name: string): string | null {
	const lower = value.toLowerCase();
	let at = lower.indexOf(`${name}=`);
	// Skip a match inside another parameter's name (e.g. "xcharset=").
	while (at > 0 && !/[;\s]/.test(lower[at - 1])) at = lower.indexOf(`${name}=`, at + 1);
	if (at === -1) return null;
	const rest = value.slice(at + name.length + 1);
	if (rest.startsWith('"')) {
		const close = rest.indexOf('"', 1);
		return close === -1 ? rest.slice(1) : rest.slice(1, close);
	}
	const end = rest.search(/[;\s]/);
	return (end === -1 ? rest : rest.slice(0, end)) || null;
}

function boundaryKind(bytes: Uint8Array, lineStart: number, lineEnd: number, boundaries: Set<string>): "open" | "close" | null {
	if (boundaries.size === 0 || lineEnd - lineStart < 3 || bytes[lineStart] !== 45 || bytes[lineStart + 1] !== 45) return null;
	// A boundary is at most 70 characters; anything longer is body text.
	if (lineEnd - lineStart > 80) return null;
	const rest = latin1.decode(bytes.subarray(lineStart + 2, lineEnd)).trimEnd();
	if (boundaries.has(rest)) return "open";
	return rest.endsWith("--") && boundaries.has(rest.slice(0, -2)) ? "close" : null;
}

function readTextPart(bytes: Uint8Array, info: PartInfo, start: number, boundaries: Set<string>): string | null {
	if (info.type !== "text/plain" && info.type !== "text/html") return null;
	const limit = Math.min(bytes.length, start + TRUNCATED_IMPORT_TEXT_BYTES);
	let end = limit;
	let lineStart = start;
	while (lineStart < limit) {
		let lineEnd = bytes.indexOf(10, lineStart);
		if (lineEnd === -1 || lineEnd > limit) lineEnd = limit;
		if (boundaryKind(bytes, lineStart, lineEnd, boundaries)) {
			end = lineStart;
			break;
		}
		lineStart = lineEnd + 1;
	}
	let data = bytes.subarray(start, end);
	if (info.encoding === "base64") data = decodeBase64Prefix(data);
	else if (info.encoding === "quoted-printable") data = decodeQuotedPrintable(data);
	let text: string;
	try {
		text = new TextDecoder(info.charset).decode(data);
	} catch {
		text = new TextDecoder().decode(data);
	}
	// The cut can land inside a multi-byte character.
	text = text.replace(/�+$/, "");
	if (info.type === "text/html") text = htmlToReadableText(text, true);
	return text.trim() || null;
}

function decodeBase64Prefix(data: Uint8Array): Uint8Array {
	const clean = latin1.decode(data).replace(/[^A-Za-z0-9+/]/g, "");
	try {
		// Padding is optional for atob; only a single leftover character (a cut quantum) cannot be decoded.
		const binary = atob(clean.length % 4 === 1 ? clean.slice(0, -1) : clean);
		return Uint8Array.from(binary, (char) => char.charCodeAt(0));
	} catch {
		return new Uint8Array();
	}
}

function hexValue(code: number): number {
	if (code >= 48 && code <= 57) return code - 48;
	const lower = code | 0x20;
	return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function decodeQuotedPrintable(data: Uint8Array): Uint8Array {
	const out = new Uint8Array(data.length);
	let length = 0;
	for (let i = 0; i < data.length; i++) {
		const byte = data[i];
		if (byte !== 61) {
			out[length++] = byte;
			continue;
		}
		// Soft line break, or an escape cut off by the truncation.
		if (data[i + 1] === 10) {
			i += 1;
		} else if (data[i + 1] === 13 && data[i + 2] === 10) {
			i += 2;
		} else if (i + 2 < data.length && hexValue(data[i + 1]) >= 0 && hexValue(data[i + 2]) >= 0) {
			out[length++] = hexValue(data[i + 1]) * 16 + hexValue(data[i + 2]);
			i += 2;
		} else if (i + 2 < data.length) {
			out[length++] = byte;
		} else {
			break;
		}
	}
	return out.subarray(0, length);
}

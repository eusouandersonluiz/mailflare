import { and, eq } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import { sanitizeFilename, storeMessageAttachments } from "@/lib/email/attachments";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { buildSnippet, isTooManyTextLinesError, parseRawMime, type ParsedEmail } from "@/lib/email/parse";
import { resolveThreadId } from "@/lib/email/threading";
import { upsertContactFromAddress } from "@/lib/contacts/service";
import { newId } from "@/lib/ids";
import { getImportMessagePlacement } from "./destination";
import type { ImportDestination } from "./destination-types";
import { applyImportHints, getImportMessageHints } from "./message-hints-utils";
import { IMPORT_RAW_PREFIX, importRawKey } from "./raw-key-utils";
import { parseTruncatedImport } from "./truncated-message";
import type { ImportMailboxResult, ImportMessageInput } from "./types";

type ImportOutcome = "imported" | "skipped" | "repaired";

export async function importMessagesToMailbox(
	env: CloudflareEnv,
	input: {
		userId: string;
		mailboxId: string;
		destination: ImportDestination;
		messages: ImportMessageInput[];
	},
): Promise<ImportMailboxResult> {
	const result: ImportMailboxResult = { imported: 0, skipped: 0, errors: [] };
	for (const message of input.messages) {
		try {
			const outcome = await importMessageToMailbox(env, {
				userId: input.userId,
				mailboxId: input.mailboxId,
				destination: input.destination,
				filename: message.filename,
				raw: message.raw,
				read: message.read,
				starred: message.starred,
			});
			if (outcome === "imported") {
				result.imported += 1;
			} else {
				// A repaired message was already there, so it still counts as skipped for existing clients.
				result.skipped += 1;
				if (outcome === "repaired") result.repaired = (result.repaired ?? 0) + 1;
			}
		} catch (error) {
			result.skipped += 1;
			result.errors.push(`${message.filename}: ${describeImportError(error)}`);
		}
	}
	return result;
}

/**
 * A message with more text lines than the parser accepts is, in the user's own export, legitimate long
 * mail far more often than an attack, so it is imported truncated instead of rejected. Every other
 * limit (parts, nesting, header size) still rejects.
 */
async function parseImportMessage(raw: ArrayBuffer): Promise<ParsedEmail> {
	try {
		return await parseRawMime(raw);
	} catch (error) {
		if (!isTooManyTextLinesError(error)) throw error;
		return parseTruncatedImport(raw);
	}
}

/**
 * Writes are ordered so that a Worker killed at any point (CPU limit) leaves something a re-import
 * completes: the .eml is stored first under a key derived from the message, then the row, then the
 * attachments. A new row therefore never points at a missing .eml, and a duplicate is checked and repaired.
 */
async function importMessageToMailbox(
	env: CloudflareEnv,
	input: {
		userId: string;
		mailboxId: string;
		destination: ImportDestination;
		filename: string;
		raw: ArrayBuffer;
		read?: boolean;
		starred?: boolean;
	},
): Promise<ImportOutcome> {
	const parsed = await parseImportMessage(input.raw);
	const db = getDb(env);
	const providerMessageId = parsed.messageId ?? `import:${input.filename}:${input.raw.byteLength}`;

	const [existing] = await db
		.select({ id: messages.id, read: messages.read, starred: messages.starred, rawR2Key: messages.rawR2Key })
		.from(messages)
		.where(and(eq(messages.mailboxId, input.mailboxId), eq(messages.providerMessageId, providerMessageId)))
		.limit(1);
	if (existing) {
		// Re-imports only add read/starred state, so local changes are never undone.
		const read = existing.read || input.read === true;
		const starred = existing.starred || input.starred === true;
		if (read !== existing.read || starred !== existing.starred) {
			await db.update(messages).set({ read, starred }).where(eq(messages.id, existing.id));
		}
		return (await repairImportedMessage(env, db, existing, input.raw, parsed.attachments)) ? "repaired" : "skipped";
	}

	const messageId = newId("msg");
	const rawR2Key = await importRawKey(input.mailboxId, providerMessageId);
	const fromAddr = parsed.fromAddr ?? "unknown";
	const toAddr = parsed.toAddr ?? "";
	const createdAt = parsed.date ?? new Date();
	const hints = getImportMessageHints(input.raw);
	const placement = getImportMessagePlacement(applyImportHints(input.destination, hints));
	const read = input.read ?? hints.read ?? placement.direction === "outbound";
	const starred = input.starred ?? hints.starred ?? false;
	const threadId = await resolveThreadId(db, {
		mailboxId: input.mailboxId,
		messageId: parsed.messageId,
		inReplyTo: parsed.inReplyTo,
		references: parsed.references,
	});

	// An object already at the key was left by an earlier attempt that died before its insert: not ours to delete.
	const rawCreated = (await env.BUCKET.head(rawR2Key)) === null;
	await env.BUCKET.put(rawR2Key, input.raw, {
		httpMetadata: { contentType: "message/rfc822" },
	});

	try {
		await db.insert(messages).values({
			id: messageId,
			userId: input.userId,
			mailboxId: input.mailboxId,
			folderId: placement.folderId,
			direction: placement.direction,
			providerMessageId,
			fromAddr,
			toAddr,
			ccAddr: parsed.ccAddr,
			replyTo: parsed.replyTo,
			subject: parsed.subject,
			snippet: buildSnippet(parsed.text, parsed.html),
			textBody: parsed.text,
			htmlBody: parsed.html,
			rawR2Key,
			status: placement.status,
			privateDraft: placement.status === "draft",
			read,
			starred,
			threadId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references.length ? parsed.references.join(" ") : null,
			createdAt,
		});
	} catch (error) {
		if (rawCreated) await deleteUnreferencedRaw(env, db, rawR2Key);
		throw error;
	}

	try {
		await storeMessageAttachments(env, messageId, parsed.attachments, { validate: false });
	} catch (error) {
		await deleteMessageWithObjects(env, db, messageId, rawR2Key);
		throw error;
	}

	// The contact is a by-product: the message is already stored, so a failed update must not discard it.
	await upsertContactFromAddress(env, {
		userId: input.userId,
		address: placement.direction === "outbound" ? toAddr : fromAddr,
		source: placement.direction === "outbound" ? "outbound" : "inbound",
	}).catch((error) => console.error("Import contact update failed", input.filename, describeImportError(error)));

	return "imported";
}

/** Cleanup after a failed insert. A concurrent import of the same message may have stored a row for the key meanwhile. */
async function deleteUnreferencedRaw(env: CloudflareEnv, db: AppDatabase, rawR2Key: string): Promise<void> {
	try {
		const [row] = await db.select({ id: messages.id }).from(messages).where(eq(messages.rawR2Key, rawR2Key)).limit(1);
		if (!row) await env.BUCKET.delete(rawR2Key);
	} catch (error) {
		console.error("Import raw cleanup failed", rawR2Key, describeImportError(error));
	}
}

/**
 * Completes an imported message that an interrupted run left without its .eml or without (some of) its
 * attachments. Only rows this importer wrote (`imports/` keys) are touched, and nothing is deleted or
 * duplicated: an attachment row is matched by name and size before anything new is stored.
 */
async function repairImportedMessage(
	env: CloudflareEnv,
	db: AppDatabase,
	existing: { id: string; rawR2Key: string | null },
	raw: ArrayBuffer,
	attachments: AttachmentContent[],
): Promise<boolean> {
	if (!existing.rawR2Key?.startsWith(IMPORT_RAW_PREFIX)) return false;
	let repaired = false;
	if ((await env.BUCKET.head(existing.rawR2Key)) === null) {
		await env.BUCKET.put(existing.rawR2Key, raw, {
			httpMetadata: { contentType: "message/rfc822" },
		});
		repaired = true;
	}
	if (attachments.length === 0) return repaired;

	const rows = await db
		.select({ filename: messageAttachments.filename, size: messageAttachments.size, r2Key: messageAttachments.r2Key })
		.from(messageAttachments)
		.where(eq(messageAttachments.messageId, existing.id));
	const missing: AttachmentContent[] = [];
	for (const attachment of attachments) {
		const filename = sanitizeFilename(attachment.filename);
		const index = rows.findIndex((row) => row.filename === filename && row.size === attachment.content.byteLength);
		if (index === -1) {
			missing.push(attachment);
			continue;
		}
		const [row] = rows.splice(index, 1);
		if ((await env.BUCKET.head(row.r2Key)) === null) {
			await env.BUCKET.put(row.r2Key, attachment.content, {
				httpMetadata: { contentType: attachment.type },
				customMetadata: { filename, messageId: existing.id },
			});
			repaired = true;
		}
	}
	if (missing.length) {
		await storeMessageAttachments(env, existing.id, missing, { validate: false });
		repaired = true;
	}
	return repaired;
}

/**
 * Drizzle wraps driver errors as "Failed query: <sql> params: <values>", which
 * hides the reason and repeats message data; the driver's own message is on `cause`.
 */
export function describeImportError(error: unknown): string {
	if (!(error instanceof Error)) return "Import failed";
	return error.cause instanceof Error && error.message.startsWith("Failed query") ? error.cause.message : error.message;
}

import type {
	AttachmentScanRow,
	MessageScanRow,
	OrphanScanCursor,
	OrphanScanResult,
	OrphanScanSource,
} from "./orphan-scan-types";

export const ORPHAN_SCAN_DEFAULT_LIMIT = 200;
export const ORPHAN_SCAN_MAX_LIMIT = 500;
/** Workers allow six simultaneous outgoing connections; more would only queue. */
export const ORPHAN_SCAN_CONCURRENCY = 6;
const SUBJECT_CHARS = 60;

export function parseOrphanScanLimit(value: unknown): number {
	const limit = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
	if (!Number.isFinite(limit)) return ORPHAN_SCAN_DEFAULT_LIMIT;
	return Math.min(ORPHAN_SCAN_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/** `m:<message id>` or `a:<attachment id>` (the id may be empty: start of that table). Null when malformed. */
export function parseOrphanScanCursor(value: unknown): OrphanScanCursor | null {
	if (value === null || value === undefined || value === "") return { table: "messages", after: null };
	if (typeof value !== "string" || value.length > 300) return null;
	const table = value.startsWith("m:") ? "messages" : value.startsWith("a:") ? "attachments" : null;
	return table ? { table, after: value.slice(2) || null } : null;
}

export function formatOrphanScanCursor(cursor: OrphanScanCursor): string {
	return `${cursor.table === "messages" ? "m" : "a"}:${cursor.after ?? ""}`;
}

/** The rows whose object `head` reports as absent (null or undefined). A `head` that throws fails the scan: unknown is not missing. */
export async function findMissingObjects<T>(
	rows: T[],
	keyOf: (row: T) => string,
	head: (key: string) => Promise<unknown>,
	concurrency = ORPHAN_SCAN_CONCURRENCY,
): Promise<T[]> {
	const missing = new Array<boolean>(rows.length).fill(false);
	let next = 0;
	async function worker() {
		while (next < rows.length) {
			const index = next++;
			const object = await head(keyOf(rows[index]));
			missing[index] = object === null || object === undefined;
		}
	}
	await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, rows.length)) }, worker));
	return rows.filter((_, index) => missing[index]);
}

/**
 * One page of the scan, read only. `limit` bounds the rows read and the `head` calls of the whole page:
 * messages are walked first by id, and attachments start once the messages are exhausted.
 */
export async function scanForOrphans(
	source: OrphanScanSource,
	head: (key: string) => Promise<unknown>,
	options: { cursor: OrphanScanCursor; limit: number },
): Promise<OrphanScanResult> {
	const result: OrphanScanResult = { scanned: { messages: 0, attachments: 0 }, orphans: [], attachmentOrphans: [], nextCursor: null };
	let cursor: OrphanScanCursor | null = options.cursor;
	let budget = options.limit;

	if (cursor.table === "messages") {
		const rows: MessageScanRow[] = await source.listMessages(cursor.after, budget);
		result.scanned.messages = rows.length;
		result.orphans = (await findMissingObjects(rows, (row) => row.rawR2Key, head)).map((row) => ({
			id: row.id,
			rawR2Key: row.rawR2Key,
			date: row.createdAt && !Number.isNaN(row.createdAt.getTime()) ? row.createdAt.toISOString() : null,
			from: row.fromAddr,
			subject: (row.subject ?? "").slice(0, SUBJECT_CHARS),
		}));
		cursor = rows.length < budget ? { table: "attachments", after: null } : { table: "messages", after: rows[rows.length - 1].id };
		budget -= rows.length;
	}

	if (cursor.table === "attachments" && budget > 0) {
		const rows: AttachmentScanRow[] = await source.listAttachments(cursor.after, budget);
		result.scanned.attachments = rows.length;
		result.attachmentOrphans = (await findMissingObjects(rows, (row) => row.r2Key, head)).map((row) => ({
			id: row.id,
			messageId: row.messageId,
			r2Key: row.r2Key,
			filename: row.filename,
		}));
		cursor = rows.length < budget ? null : { table: "attachments", after: rows[rows.length - 1].id };
	}

	result.nextCursor = cursor ? formatOrphanScanCursor(cursor) : null;
	return result;
}

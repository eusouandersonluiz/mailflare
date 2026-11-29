import { and, asc, gt, isNotNull } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import type { MessageScanRow, OrphanScanCursor, OrphanScanResult, OrphanScanSource } from "./orphan-scan-types";
import { scanForOrphans } from "./orphan-scan-utils";

/**
 * Reports messages and attachments whose bucket object is missing (an import killed between its
 * database write and its upload, before the importer stored the .eml first). Read only: it selects
 * a few columns by primary key order and sends one HEAD per row; it never writes to the database or the bucket.
 */
export async function scanImportOrphans(env: CloudflareEnv, options: { cursor: OrphanScanCursor; limit: number }): Promise<OrphanScanResult> {
	const db = getDb(env);
	const source: OrphanScanSource = {
		listMessages: async (after, limit) =>
			(await db
				.select({ id: messages.id, rawR2Key: messages.rawR2Key, createdAt: messages.createdAt, fromAddr: messages.fromAddr, subject: messages.subject })
				.from(messages)
				.where(and(isNotNull(messages.rawR2Key), after ? gt(messages.id, after) : undefined))
				.orderBy(asc(messages.id))
				.limit(limit)) as MessageScanRow[],
		listAttachments: (after, limit) =>
			db
				.select({ id: messageAttachments.id, messageId: messageAttachments.messageId, r2Key: messageAttachments.r2Key, filename: messageAttachments.filename })
				.from(messageAttachments)
				.where(after ? gt(messageAttachments.id, after) : undefined)
				.orderBy(asc(messageAttachments.id))
				.limit(limit),
	};
	return scanForOrphans(source, (key) => env.BUCKET.head(key), options);
}

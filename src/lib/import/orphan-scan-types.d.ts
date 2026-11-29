export type OrphanScanCursor = { table: "messages" | "attachments"; after: string | null };

export type MessageScanRow = { id: string; rawR2Key: string; createdAt: Date | null; fromAddr: string; subject: string | null };

export type AttachmentScanRow = { id: string; messageId: string; r2Key: string; filename: string };

/** Rows in id order, strictly after `after`, at most `limit`. */
export interface OrphanScanSource {
	listMessages(after: string | null, limit: number): Promise<MessageScanRow[]>;
	listAttachments(after: string | null, limit: number): Promise<AttachmentScanRow[]>;
}

export type OrphanScanResult = {
	scanned: { messages: number; attachments: number };
	/** Messages whose `raw_r2_key` object is not in the bucket. */
	orphans: Array<{ id: string; rawR2Key: string; date: string | null; from: string; subject: string }>;
	/** Attachment rows whose `r2_key` object is not in the bucket. */
	attachmentOrphans: Array<{ id: string; messageId: string; r2Key: string; filename: string }>;
	/** Pass back as `cursor` for the next page; null when both tables are done. */
	nextCursor: string | null;
};

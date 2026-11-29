export type ImportMessagesResponse = {
	imported?: number;
	skipped?: number;
	errors?: string[];
	/** Already imported messages (counted in `skipped`) whose missing .eml or attachments this upload restored. */
	repaired?: number;
	/** Messages in the upload beyond the per-request limit that were not imported. */
	truncated?: number;
	error?: string;
};

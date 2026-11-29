export type ImportMailboxResult = {
	imported: number;
	skipped: number;
	errors: string[];
	/**
	 * Messages that were already imported (so also counted in `skipped`) but had lost their .eml or
	 * attachments to an interrupted run, and were completed by this one. Absent when there are none.
	 */
	repaired?: number;
};

export type ImportMessageInput = {
	filename: string;
	raw: ArrayBuffer;
	/** Source read state; when omitted, only outbound mail is imported as read. */
	read?: boolean;
	starred?: boolean;
};

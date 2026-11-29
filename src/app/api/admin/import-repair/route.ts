import { NextResponse } from "next/server";
import { assertAdmin } from "@/lib/auth/admin";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { scanImportOrphans } from "@/lib/import/orphan-scan";
import { parseOrphanScanCursor, parseOrphanScanLimit } from "@/lib/import/orphan-scan-utils";

/**
 * Admin-only report of messages and attachments whose object is missing from the bucket, one page per
 * request (`cursor`, `limit` default 200, max 500 rows and HEAD requests). It is always a dry run: nothing
 * is written, deleted or modified here, and there is no fix mode. The repair is to import the original
 * .eml/.mbox again through the normal import, which completes the missing .eml and attachments of a
 * message it already has (see "Repairing an interrupted import" in docs/import.md).
 */
async function scan(request: Request, input: { cursor: unknown; limit: unknown; dryRun?: unknown }, mutation: boolean) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	try {
		assertAdmin(auth.user);
	} catch {
		return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	}
	if (mutation && !hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	if (input.dryRun !== undefined && input.dryRun !== true) {
		return NextResponse.json({ error: "Only dry runs are supported. To repair, import the original .eml or .mbox again." }, { status: 400 });
	}
	const cursor = parseOrphanScanCursor(input.cursor);
	if (!cursor) return NextResponse.json({ error: "Invalid cursor" }, { status: 400 });
	const result = await scanImportOrphans(env, { cursor, limit: parseOrphanScanLimit(input.limit) });
	return NextResponse.json({ dryRun: true, ...result });
}

export async function GET(request: Request) {
	const params = new URL(request.url).searchParams;
	return scan(request, { cursor: params.get("cursor"), limit: params.get("limit") }, false);
}

/** Same scan with a JSON body `{ cursor?, limit?, dryRun? }`. `dryRun` defaults to true and `false` is refused. */
export async function POST(request: Request) {
	let body: { cursor?: unknown; limit?: unknown; dryRun?: unknown } = {};
	try {
		const parsed: unknown = await request.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed;
	} catch {
		// An empty body is a default dry run.
	}
	return scan(request, { cursor: body.cursor, limit: body.limit, dryRun: body.dryRun }, true);
}

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
	ORPHAN_SCAN_DEFAULT_LIMIT,
	ORPHAN_SCAN_MAX_LIMIT,
	findMissingObjects,
	formatOrphanScanCursor,
	parseOrphanScanCursor,
	parseOrphanScanLimit,
	scanForOrphans,
} from "../src/lib/import/orphan-scan-utils.ts";

const messageRow = (n, extra = {}) => ({ id: `msg_${String(n).padStart(3, "0")}`, rawR2Key: `imports/${n}.eml`, createdAt: new Date(Date.UTC(2021, 0, n)), fromAddr: `sender${n}@example.org`, subject: `Subject ${n}`, ...extra });
const attachmentRow = (n) => ({ id: `att_${String(n).padStart(3, "0")}`, messageId: "msg_001", r2Key: `attachments/msg_001/att_${n}/file-${n}.pdf`, filename: `file-${n}.pdf` });

/** An in-memory source that pages by id like the SQL does, and records what was asked of it. */
function fakeSource(messages, attachments, calls = []) {
	const page = (rows, after, limit) => rows.filter((row) => after === null || row.id > after).slice(0, limit);
	return {
		calls,
		listMessages: async (after, limit) => { calls.push(["messages", after, limit]); return page(messages, after, limit); },
		listAttachments: async (after, limit) => { calls.push(["attachments", after, limit]); return page(attachments, after, limit); },
	};
}
const headOf = (present, seen = []) => async (key) => { seen.push(key); return present.has(key) ? { key } : null; };

test("limit and cursor parsing", () => {
	assert.equal(ORPHAN_SCAN_DEFAULT_LIMIT, 200);
	assert.equal(ORPHAN_SCAN_MAX_LIMIT, 500);
	assert.equal(parseOrphanScanLimit(null), 200);
	assert.equal(parseOrphanScanLimit(""), 200);
	assert.equal(parseOrphanScanLimit("abc"), 200);
	assert.equal(parseOrphanScanLimit("50"), 50);
	assert.equal(parseOrphanScanLimit(50.9), 50);
	assert.equal(parseOrphanScanLimit("9999"), 500);
	assert.equal(parseOrphanScanLimit(0), 1);
	assert.equal(parseOrphanScanLimit(-5), 1);
	assert.deepEqual(parseOrphanScanCursor(null), { table: "messages", after: null });
	assert.deepEqual(parseOrphanScanCursor(""), { table: "messages", after: null });
	assert.deepEqual(parseOrphanScanCursor("m:msg_010"), { table: "messages", after: "msg_010" });
	assert.deepEqual(parseOrphanScanCursor("a:"), { table: "attachments", after: null });
	assert.deepEqual(parseOrphanScanCursor("a:att_2"), { table: "attachments", after: "att_2" });
	assert.equal(parseOrphanScanCursor("x:1"), null);
	assert.equal(parseOrphanScanCursor(12), null);
	assert.equal(parseOrphanScanCursor(`m:${"x".repeat(400)}`), null);
	assert.equal(formatOrphanScanCursor({ table: "attachments", after: null }), "a:");
	assert.equal(formatOrphanScanCursor({ table: "messages", after: "msg_1" }), "m:msg_1");
});

test("missing objects are found in order, with bounded concurrency", async () => {
	let running = 0;
	let peak = 0;
	const head = async (key) => {
		running += 1;
		peak = Math.max(peak, running);
		await new Promise((resolve) => setTimeout(resolve, 1));
		running -= 1;
		return key % 3 === 0 ? null : { key };
	};
	const keys = Array.from({ length: 40 }, (_, index) => index);
	assert.deepEqual(await findMissingObjects(keys, (key) => key, head, 4), keys.filter((key) => key % 3 === 0));
	assert.equal(peak, 4);
	assert.deepEqual(await findMissingObjects([], (key) => key, head), []);
	// An unreadable bucket is an error, never a list of "orphans".
	await assert.rejects(findMissingObjects([1], (key) => key, async () => { throw new Error("R2 unavailable"); }), /R2 unavailable/);
});

test("a scan pages through messages, then attachments, inside one row budget", async () => {
	const messages = [1, 2, 3, 4, 5].map((n) => messageRow(n, n === 2 ? { subject: "S".repeat(100) } : n === 4 ? { subject: null, createdAt: null } : {}));
	const attachments = [1, 2, 3].map(attachmentRow);
	const present = new Set([messages[0], messages[2], messages[4]].map((row) => row.rawR2Key).concat(attachments[0].r2Key, attachments[2].r2Key));
	const source = fakeSource(messages, attachments);
	const seen = [];
	const pages = [];
	let cursor = null;
	do {
		const page = await scanForOrphans(source, headOf(present, seen), { cursor: parseOrphanScanCursor(cursor), limit: 3 });
		pages.push(page);
		cursor = page.nextCursor;
	} while (cursor);

	assert.deepEqual(pages.map((page) => [page.scanned, page.nextCursor]), [
		[{ messages: 3, attachments: 0 }, "m:msg_003"],
		[{ messages: 2, attachments: 1 }, "a:att_001"],
		[{ messages: 0, attachments: 2 }, null],
	]);
	assert.deepEqual(pages.flatMap((page) => page.orphans), [
		{ id: "msg_002", rawR2Key: "imports/2.eml", date: "2021-01-02T00:00:00.000Z", from: "sender2@example.org", subject: "S".repeat(60) },
		{ id: "msg_004", rawR2Key: "imports/4.eml", date: null, from: "sender4@example.org", subject: "" },
	]);
	assert.deepEqual(pages.flatMap((page) => page.attachmentOrphans), [{ id: "att_002", messageId: "msg_001", r2Key: attachments[1].r2Key, filename: "file-2.pdf" }]);
	// Every row was looked at exactly once, and no page asked for more than its budget.
	assert.equal(seen.length, 8);
	assert.equal(new Set(seen).size, 8);
	assert.deepEqual(source.calls, [["messages", null, 3], ["messages", "msg_003", 3], ["attachments", null, 1], ["attachments", "att_001", 3]]);
});

test("a page that ends exactly at the budget hands over to attachments on the next call", async () => {
	const source = fakeSource([1, 2].map((n) => messageRow(n)), [attachmentRow(1)]);
	const first = await scanForOrphans(source, headOf(new Set()), { cursor: parseOrphanScanCursor(null), limit: 2 });
	assert.equal(first.nextCursor, "m:msg_002");
	assert.equal(first.orphans.length, 2);
	const second = await scanForOrphans(source, headOf(new Set()), { cursor: parseOrphanScanCursor(first.nextCursor), limit: 2 });
	assert.deepEqual(second.scanned, { messages: 0, attachments: 1 });
	assert.equal(second.nextCursor, null);
	const empty = await scanForOrphans(fakeSource([], []), headOf(new Set()), { cursor: parseOrphanScanCursor(null), limit: 200 });
	assert.deepEqual(empty, { scanned: { messages: 0, attachments: 0 }, orphans: [], attachmentOrphans: [], nextCursor: null });
});

// The route, on the real schema: admin only, and read only on both the database and the bucket.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-import-repair-route-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export * as route from "./src/app/api/admin/import-repair/route.ts";
		`,
		resolveDir: root,
		sourcefile: "import-repair-route-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true, platform: "node", format: "esm", target: "node24",
	tsconfig: join(root, "tsconfig.json"), packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, createSession, route } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

async function routeFixture(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('admin', 'admin@one.test', 'hash', 'Admin', 'admin', 1), ('user', 'user@one.test', 'hash', 'User', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'admin', 'one.test', 'zone', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'user', 'd1', 'user', 1);
	`);
	const addMessage = sql.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, raw_r2_key, created_at) VALUES (?, 'user', 'mb1', 'inbound', ?, 'user@one.test', ?, ?, ?)");
	addMessage.run("msg_a", "a@example.org", "Kept", "imports/a.eml", 1612260000);
	addMessage.run("msg_b", "b@example.org", `Lost ${"x".repeat(80)}`, "imports/b.eml", 1612260000);
	addMessage.run("msg_c", "c@example.org", "No raw at all", null, 1612260000);
	addMessage.run("msg_d", "d@example.org", "Lost too", "imports/d.eml", 1612260000);
	const addAttachment = sql.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES (?, 'msg_a', ?, 'application/pdf', 3, ?, 1)");
	addAttachment.run("att_a", "kept.pdf", "attachments/msg_a/att_a/kept.pdf");
	addAttachment.run("att_b", "lost.pdf", "attachments/msg_a/att_b/lost.pdf");

	const bucketCalls = [];
	const present = new Set(["imports/a.eml", "attachments/msg_a/att_a/kept.pdf"]);
	const refuse = (name) => async () => { bucketCalls.push(name); throw new Error(`${name} must not be called`); };
	const env = {
		DB: database, MAILFLARE_RUNTIME: "node", CF_TOKEN: "test-only",
		BUCKET: { head: async (key) => { bucketCalls.push(`head ${key}`); return present.has(key) ? { key } : null; }, put: refuse("put"), delete: refuse("delete"), get: refuse("get") },
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const sessions = { admin: await createSession(env, "admin"), user: await createSession(env, "user") };
	// No actor: a token that is not a session (the cookie path needs a Next request scope).
	const headers = (actor) => ({ Authorization: `Bearer ${actor ? sessions[actor] : "not-a-session"}` });
	const read = async (response) => ({ status: response.status, data: await response.json() });
	const snapshot = () => JSON.stringify([sql.prepare("SELECT * FROM messages ORDER BY id").all(), sql.prepare("SELECT * FROM message_attachments ORDER BY id").all()]);
	return {
		bucketCalls, snapshot,
		get: (actor, query = "") => route.GET(new Request(`https://mail.test/api/admin/import-repair${query}`, { headers: headers(actor) })).then(read),
		post: (actor, body) => route.POST(new Request("https://mail.test/api/admin/import-repair", {
			method: "POST", headers: { ...headers(actor), "Content-Type": "application/json", Origin: "https://mail.test" }, body: body === undefined ? undefined : JSON.stringify(body),
		})).then(read),
	};
}

test("the repair report is for administrators only", async (t) => {
	const f = await routeFixture(t);
	assert.equal((await f.get(null)).status, 401);
	assert.equal((await f.post(null, {})).status, 401);
	assert.deepEqual(await f.get("user"), { status: 403, data: { error: "Forbidden" } });
	assert.deepEqual(await f.post("user", {}), { status: 403, data: { error: "Forbidden" } });
	assert.deepEqual(f.bucketCalls, []);
});

test("the report lists rows whose object is missing and writes nothing", async (t) => {
	const f = await routeFixture(t);
	const before = f.snapshot();
	const expected = {
		dryRun: true,
		scanned: { messages: 3, attachments: 2 },
		orphans: [
			{ id: "msg_b", rawR2Key: "imports/b.eml", date: "2021-02-02T10:00:00.000Z", from: "b@example.org", subject: `Lost ${"x".repeat(55)}` },
			{ id: "msg_d", rawR2Key: "imports/d.eml", date: "2021-02-02T10:00:00.000Z", from: "d@example.org", subject: "Lost too" },
		],
		attachmentOrphans: [{ id: "att_b", messageId: "msg_a", r2Key: "attachments/msg_a/att_b/lost.pdf", filename: "lost.pdf" }],
		nextCursor: null,
	};
	assert.deepEqual(await f.get("admin"), { status: 200, data: expected });
	// POST defaults to the same dry run, with or without a body.
	assert.deepEqual(await f.post("admin", undefined), { status: 200, data: expected });
	assert.deepEqual(await f.post("admin", { dryRun: true }), { status: 200, data: expected });
	// There is no fix mode.
	const refused = await f.post("admin", { dryRun: false });
	assert.equal(refused.status, 400);
	assert.match(refused.data.error, /Only dry runs/);

	assert.equal(f.snapshot(), before);
	assert.ok(f.bucketCalls.length > 0);
	assert.ok(f.bucketCalls.every((call) => call.startsWith("head ")), `unexpected bucket calls: ${f.bucketCalls}`);
	// The row without a raw key is not scanned at all.
	assert.ok(!f.bucketCalls.includes("head null"));
});

test("the report pages with limit and cursor", async (t) => {
	const f = await routeFixture(t);
	const first = await f.get("admin", "?limit=2");
	assert.deepEqual(first.data.scanned, { messages: 2, attachments: 0 });
	assert.deepEqual(first.data.orphans.map((row) => row.id), ["msg_b"]);
	assert.equal(first.data.nextCursor, "m:msg_b");
	const second = await f.get("admin", `?limit=2&cursor=${encodeURIComponent(first.data.nextCursor)}`);
	assert.deepEqual(second.data.scanned, { messages: 1, attachments: 1 });
	assert.deepEqual(second.data.orphans.map((row) => row.id), ["msg_d"]);
	assert.equal(second.data.nextCursor, "a:att_a");
	const third = await f.post("admin", { limit: 2, cursor: second.data.nextCursor });
	assert.deepEqual(third.data.attachmentOrphans.map((row) => row.id), ["att_b"]);
	assert.equal(third.data.nextCursor, null);
	assert.equal((await f.get("admin", "?cursor=bogus")).status, 400);
});

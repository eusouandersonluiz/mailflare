import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("import-robustness", `
	export { importMessagesToMailbox } from "./src/lib/import/service.ts";
	export { importRawKey } from "./src/lib/import/raw-key-utils.ts";
	export { TRUNCATED_IMPORT_MARKER, TRUNCATED_IMPORT_TEXT_BYTES, extractLeadingText, isTruncatedImportText, parseTruncatedImport } from "./src/lib/import/truncated-message.ts";
	export { MIME_LIMITS } from "./src/lib/email/mime-preflight.ts";
`);

const SEED = `
	INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 1);
`;
const enc = new TextEncoder();
const eml = (lines) => enc.encode(lines.join("\r\n")).buffer;
const plain = eml(["From: Iris <iris@example.org>", "To: Kevin <kevin@example.com>", "Subject: Offer", "Message-ID: <offer-1@example.org>", "Date: Tue, 2 Feb 2021 10:00:00 +0000", "", "Hello"]);
const withAttachment = eml([
	"From: Iris <iris@example.org>", "To: Kevin <kevin@example.com>", "Subject: Files", "Message-ID: <files-1@example.org>",
	'Content-Type: multipart/mixed; boundary="b"', "",
	"--b", "Content-Type: text/plain", "", "See attached",
	"--b", "Content-Type: application/pdf", "Content-Transfer-Encoding: base64", 'Content-Disposition: attachment; filename="a.pdf"', "", "QUFBQUFB",
	"--b", "Content-Type: text/csv", "Content-Transfer-Encoding: base64", 'Content-Disposition: attachment; filename="b.csv"', "", "YSxiLGM=",
	"--b--", "",
]);

/** An R2 stand-in that keeps objects in a map and appends every call to `log`, shared with the database spy. */
function fakeBucket(log) {
	const objects = new Map();
	return {
		objects,
		head: async (key) => { log.push(`head ${key}`); return objects.has(key) ? { key } : null; },
		get: async (key) => (objects.has(key) ? { arrayBuffer: async () => objects.get(key) } : null),
		put: async (key, value) => { log.push(`put ${key}`); objects.set(key, value); },
		delete: async (keys) => { for (const key of [keys].flat()) { log.push(`delete ${key}`); objects.delete(key); } },
	};
}

/** Logs message inserts in the shared call log; `failInsert()` makes the next one throw like a D1 error. */
function spyDatabase(database, log) {
	const state = { failNext: false };
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => {
		if (/^insert into "messages"/i.test(sql)) {
			if (state.failNext) {
				state.failNext = false;
				log.push("insert messages (failed)");
				throw new Error("D1_ERROR: Network connection lost.");
			}
			log.push("insert messages");
		}
		return prepare(sql);
	};
	return () => { state.failNext = true; };
}

async function fixture(t) {
	const { env, sqlite } = await newDatabase(t, SEED);
	const log = [];
	const failInsert = spyDatabase(env.DB, log);
	env.BUCKET = fakeBucket(log);
	const run = (raw, filename = "takeout-1.eml") => app.importMessagesToMailbox(env, { userId: "u1", mailboxId: "mb1", destination: { type: "system", section: "inbox" }, messages: [{ filename, raw }] });
	const rows = () => sqlite.prepare("SELECT id, raw_r2_key AS rawR2Key, provider_message_id AS providerMessageId FROM messages ORDER BY created_at, id").all().map((row) => ({ ...row }));
	const attachments = () => sqlite.prepare("SELECT filename, r2_key AS r2Key FROM message_attachments ORDER BY filename").all().map((row) => ({ ...row }));
	return { env, sqlite, log, failInsert, run, rows, attachments, bucket: env.BUCKET };
}

test("the raw key is derived from the mailbox and the message id", async () => {
	const key = await app.importRawKey("mb1", "<offer-1@example.org>");
	assert.match(key, /^imports\/[0-9a-f]{64}\.eml$/);
	assert.equal(key, await app.importRawKey("mb1", "<offer-1@example.org>"));
	assert.notEqual(key, await app.importRawKey("mb2", "<offer-1@example.org>"));
	assert.notEqual(key, await app.importRawKey("mb1", "<offer-2@example.org>"));
	// The separator keeps ("a", "bc") and ("ab", "c") apart.
	assert.notEqual(await app.importRawKey("a", "bc"), await app.importRawKey("ab", "c"));
});

test("the .eml is stored before the row is inserted, under the derived key", async (t) => {
	const f = await fixture(t);
	assert.deepEqual(await f.run(plain), { imported: 1, skipped: 0, errors: [] });
	const key = await app.importRawKey("mb1", "<offer-1@example.org>");
	assert.deepEqual(f.log, [`head ${key}`, `put ${key}`, "insert messages"]);
	const [row] = f.rows();
	assert.match(row.id, /^msg_/);
	assert.equal(row.rawR2Key, key);
	assert.equal(f.bucket.objects.get(key).byteLength, plain.byteLength);
});

test("a run killed between the upload and the insert is completed by the retry, without a duplicate", async (t) => {
	const f = await fixture(t);
	const key = await app.importRawKey("mb1", "<offer-1@example.org>");
	// What a killed Worker leaves: the object, and no row (no cleanup code ran).
	f.bucket.objects.set(key, plain);
	assert.deepEqual(await f.run(plain), { imported: 1, skipped: 0, errors: [] });
	assert.deepEqual(await f.run(plain), { imported: 0, skipped: 1, errors: [] });
	assert.equal(f.rows().length, 1);
	assert.deepEqual([...f.bucket.objects.keys()], [key]);
});

test("a failed insert removes the object this call created, and the retry imports the message once", async (t) => {
	const f = await fixture(t);
	const key = await app.importRawKey("mb1", "<offer-1@example.org>");
	f.failInsert();
	const failed = await f.run(plain);
	assert.equal(failed.imported, 0);
	assert.equal(failed.skipped, 1);
	assert.match(failed.errors[0], /takeout-1\.eml: D1_ERROR: Network connection lost/);
	assert.deepEqual(f.log, [`head ${key}`, `put ${key}`, "insert messages (failed)", `delete ${key}`]);
	assert.equal(f.bucket.objects.size, 0);
	assert.equal(f.rows().length, 0);

	assert.deepEqual(await f.run(plain), { imported: 1, skipped: 0, errors: [] });
	assert.equal(f.rows().length, 1);
	assert.ok(f.bucket.objects.has(key));
});

test("a failed insert keeps an object that was already there", async (t) => {
	const f = await fixture(t);
	const key = await app.importRawKey("mb1", "<offer-1@example.org>");
	f.bucket.objects.set(key, plain);
	f.failInsert();
	assert.equal((await f.run(plain)).errors.length, 1);
	assert.ok(f.bucket.objects.has(key));
	assert.ok(!f.log.some((entry) => entry.startsWith("delete")));
});

test("an existing message whose .eml is missing is completed and counted as repaired", async (t) => {
	const f = await fixture(t);
	await f.run(plain);
	// Rows from before this change have keys named after the message id; they are kept as they are.
	f.sqlite.exec("UPDATE messages SET raw_r2_key = 'imports/msg_legacy.eml'");
	f.bucket.objects.clear();
	f.log.length = 0;

	assert.deepEqual(await f.run(plain), { imported: 0, skipped: 1, errors: [], repaired: 1 });
	assert.deepEqual(f.log, ["head imports/msg_legacy.eml", "put imports/msg_legacy.eml"]);
	assert.equal(f.bucket.objects.get("imports/msg_legacy.eml").byteLength, plain.byteLength);
	assert.deepEqual(f.rows().map((row) => row.rawR2Key), ["imports/msg_legacy.eml"]);
});

test("an existing message whose .eml is present stays skipped and writes nothing", async (t) => {
	const f = await fixture(t);
	await f.run(plain);
	const [row] = f.rows();
	f.log.length = 0;
	assert.deepEqual(await f.run(plain), { imported: 0, skipped: 1, errors: [] });
	assert.deepEqual(f.log, [`head ${row.rawR2Key}`]);
	assert.equal(f.rows().length, 1);
});

test("a message that was not imported is never repaired", async (t) => {
	const f = await fixture(t);
	await f.run(plain);
	f.sqlite.exec("UPDATE messages SET raw_r2_key = 'inbound/delivered.eml'");
	f.bucket.objects.clear();
	f.log.length = 0;
	assert.deepEqual(await f.run(plain), { imported: 0, skipped: 1, errors: [] });
	assert.deepEqual(f.log, []);
});

test("missing attachments of an existing message are restored without duplicating rows", async (t) => {
	const f = await fixture(t);
	assert.deepEqual(await f.run(withAttachment), { imported: 1, skipped: 0, errors: [] });
	const before = f.attachments();
	assert.deepEqual(before.map((row) => row.filename), ["a.pdf", "b.csv"]);
	assert.deepEqual(await f.run(withAttachment), { imported: 0, skipped: 1, errors: [] });

	// The object of one attachment is gone: it is written back under the key its row already has.
	f.bucket.objects.delete(before[0].r2Key);
	assert.deepEqual(await f.run(withAttachment), { imported: 0, skipped: 1, errors: [], repaired: 1 });
	assert.deepEqual(f.attachments(), before);
	assert.equal(new TextDecoder().decode(f.bucket.objects.get(before[0].r2Key)), "AAAAAA");

	// Killed after the first attachment: the second has neither row nor object.
	f.sqlite.prepare("DELETE FROM message_attachments WHERE filename = 'b.csv'").run();
	f.bucket.objects.delete(before[1].r2Key);
	assert.deepEqual(await f.run(withAttachment), { imported: 0, skipped: 1, errors: [], repaired: 1 });
	const after = f.attachments();
	assert.deepEqual(after.map((row) => row.filename), ["a.pdf", "b.csv"]);
	assert.equal(after[0].r2Key, before[0].r2Key);
	assert.ok(f.bucket.objects.has(after[1].r2Key));

	// Killed before any attachment was stored.
	f.sqlite.exec("DELETE FROM message_attachments");
	assert.equal((await f.run(withAttachment)).repaired, 1);
	assert.equal(f.attachments().length, 2);
	assert.deepEqual(await f.run(withAttachment), { imported: 0, skipped: 1, errors: [] });
	assert.equal(f.attachments().length, 2);
	assert.equal(f.rows().length, 1);
});

const longHeader = [
	"From: =?UTF-8?Q?J=C3=BCrgen?= <jurgen@example.org>", "To: Kevin <kevin@example.com>, Ana <ana@example.com>", "Cc: Bo <bo@example.com>",
	"Subject: =?UTF-8?B?UmVsYXTDs3Jpbw==?= anual", "Message-ID: <long-1@example.org>", "Date: Wed, 3 Mar 2021 09:30:00 +0000",
	"In-Reply-To: <parent@example.org>",
];

test("a message over the text line limit is imported truncated, with its untouched .eml in the bucket", async (t) => {
	const f = await fixture(t);
	const raw = enc.encode([...longHeader, "Content-Type: text/plain; charset=utf-8", "", "Primeira linha do relatório", ""].join("\r\n") + "linha de dados\r\n".repeat(app.MIME_LIMITS.maxTextLines + 5_000)).buffer;
	assert.deepEqual(await f.run(raw), { imported: 1, skipped: 0, errors: [] });

	const key = await app.importRawKey("mb1", "<long-1@example.org>");
	assert.deepEqual(f.log, [`head ${key}`, `put ${key}`, "insert messages"]);
	assert.equal(f.bucket.objects.get(key), raw, "the stored .eml is the uploaded buffer, not a rebuilt message");
	const row = { ...f.sqlite.prepare("SELECT subject, from_addr, to_addr, cc_addr, provider_message_id, in_reply_to, created_at, snippet, text_body, html_body, raw_r2_key FROM messages").get() };
	assert.equal(row.subject, "Relatório anual");
	assert.match(row.from_addr, /Jürgen.*jurgen@example\.org/);
	assert.match(row.to_addr, /kevin@example\.com.*ana@example\.com/);
	assert.match(row.cc_addr, /bo@example\.com/);
	assert.equal(row.provider_message_id, "<long-1@example.org>");
	assert.equal(row.in_reply_to, "parent@example.org");
	assert.equal(row.created_at, Date.parse("2021-03-03T09:30:00Z") / 1000);
	assert.equal(row.raw_r2_key, key);
	assert.equal(row.html_body, null);
	assert.ok(row.text_body.startsWith(`${app.TRUNCATED_IMPORT_MARKER}\n\nPrimeira linha do relatório`));
	assert.ok(row.snippet.startsWith(app.TRUNCATED_IMPORT_MARKER));
	assert.ok(app.isTruncatedImportText(row.text_body));
	assert.ok(enc.encode(row.text_body).byteLength <= app.TRUNCATED_IMPORT_TEXT_BYTES + 200, "the body is cut to about 64 KiB");
	assert.ok(enc.encode(row.text_body).byteLength > app.TRUNCATED_IMPORT_TEXT_BYTES / 2);

	// Importing it again is a plain duplicate.
	assert.deepEqual(await f.run(raw), { imported: 0, skipped: 1, errors: [] });
	assert.equal(f.rows().length, 1);
});

test("other MIME limits still reject on import", async (t) => {
	const f = await fixture(t);
	const parts = enc.encode(["From: a@b.example", "Message-ID: <parts@example.org>", 'Content-Type: multipart/mixed; boundary="b"', "", ""].join("\r\n") + "--b\r\nContent-Type: text/plain\r\n\r\nx\r\n".repeat(2_000)).buffer;
	const result = await f.run(parts);
	assert.equal(result.imported, 0);
	assert.match(result.errors[0], /too many MIME parts/);
	assert.equal(f.rows().length, 0);
	assert.equal(f.bucket.objects.size, 0);
});

test("the truncated text comes from the first text part, decoded by encoding and charset", async () => {
	const text = (lines) => app.extractLeadingText(enc.encode(lines.join("\r\n")));
	assert.equal(text(["Subject: x", "", "plain body"]), "plain body");
	assert.equal(text(["Subject: x", "Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "", "Ol=E1, tudo =", "bem? 2+2=3D4"]), "Olá, tudo bem? 2+2=4");
	assert.equal(text(["Content-Type: text/plain; charset=\"utf-8\"", "Content-Transfer-Encoding: base64", "", "T2zDoSBtdW5kbw==", ""]), "Olá mundo");
	assert.equal(text(["Content-Type: text/html", "", "<p>Hi &amp; bye</p>"]), "Hi & bye");
	assert.equal(text(["Content-Type: application/pdf", "", "%PDF"]), null);
	const multipart = [
		'Content-Type: multipart/mixed; boundary="outer"', "", "preamble",
		"--outer", 'Content-Type: multipart/alternative; boundary="inner"', "",
		"--inner", "Content-Type: text/html", "", "<b>html first</b>",
		"--inner", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", "texto com acentua=C3=A7=C3=A3o", "-- ", "assinatura",
		"--inner--",
		"--outer", "Content-Type: text/plain", 'Content-Disposition: attachment; filename="notes.txt"', "", "attached notes",
		"--outer--", "",
	];
	// A "-- " signature line is not a boundary; the next part is.
	assert.equal(text(multipart), "texto com acentuação\r\n-- \r\nassinatura");
	assert.equal(text(['Content-Type: multipart/alternative; boundary="b"', "", "--b", "Content-Type: text/html", "", "<p>only html</p>", "--b--"]), "only html");
	assert.equal(text(['Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", 'Content-Disposition: attachment; filename="a.txt"', "", "x", "--b--"]), null);

	const long = app.extractLeadingText(enc.encode("Subject: x\r\n\r\n" + "é".repeat(100_000)));
	assert.ok(enc.encode(long).byteLength <= app.TRUNCATED_IMPORT_TEXT_BYTES);
	assert.ok(!long.includes("�"), "a character cut in half is dropped");
});

test("a truncated message without a readable text part still gets its headers and the marker", async () => {
	const parsed = await app.parseTruncatedImport(enc.encode(["From: a@b.example", "Subject: Only a file", "Message-ID: <f@example.org>", 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: application/zip", "", "PK", "--b--"].join("\r\n")));
	assert.equal(parsed.subject, "Only a file");
	assert.equal(parsed.messageId, "<f@example.org>");
	assert.equal(parsed.text, app.TRUNCATED_IMPORT_MARKER);
	assert.equal(parsed.html, null);
	assert.deepEqual(parsed.attachments, []);
});

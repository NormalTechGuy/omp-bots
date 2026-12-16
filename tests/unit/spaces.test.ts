import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createChat, updateChat } from "../../src/sessions/registry";
import { createSpace, decide, excerpts, publications, publish, setMember, setMode, spaces, validateTopic, visible } from "../../src/sessions/spaces";
import type { Chat } from "../../src/sessions/types";
import { agentText, msg, sessionText, toolText, userText, writeSession } from "./brain-fixtures";

let root: string, writer: Chat, reader: Chat;
let state: string | undefined, config: string | undefined, home: string | undefined;
beforeEach(() => {
	home = process.env.HOME;
	state = process.env.OMP_BOTS_STATE_DIR;
	config = process.env.OMP_BOTS_CONFIG;
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bots-spaces-"));
	process.env.HOME = root;
	process.env.OMP_BOTS_STATE_DIR = root;
	process.env.OMP_BOTS_CONFIG = path.join(root, "config.json");
	fs.writeFileSync(process.env.OMP_BOTS_CONFIG, JSON.stringify({ library: root, agents: {
		alpha: { name: "Alpha", projects: {}, env: { TOKEN: "orchid-fixture" } }, beta: { name: "Beta", projects: {} },
	} }));
	createSpace("one", "First");
	setMember("one", "alpha", { contribute: 3, read: 0 });
	setMember("one", "beta", { contribute: 0, read: 3 });
	writer = createChat("alpha", "", "Non-public title", "one");
	reader = createChat("beta", "", "Reader", "one");
});
afterEach(() => {
	if (home === undefined) delete process.env.HOME;
	else process.env.HOME = home;
	if (state === undefined) delete process.env.OMP_BOTS_STATE_DIR;
	else process.env.OMP_BOTS_STATE_DIR = state;
	if (config === undefined) delete process.env.OMP_BOTS_CONFIG;
	else process.env.OMP_BOTS_CONFIG = config;
	fs.rmSync(root, { recursive: true, force: true });
});

test("current source and reader ceilings govern every level, without exposing private metadata", () => {
	const file = writeSession(root, writer.id, root, [userText("m", "Exact choice")]);
	updateChat("alpha", writer.id, { file, topic: "Release" });
	publish(writer, "activity", "Non-public title", "unsafe");
	publish(writer, "activity", "Release", "turn");
	publish(writer, "summary", "Chosen option", "observation");
	publish(writer, "excerpt", "Exact choice", "m");
	for (const read of [3, 2, 1, 0] as const) {
		setMember("one", "beta", { read, contribute: 0 });
		const items = visible(reader);
		expect(items.map(i => i.level).sort()).toEqual(([1, 2, 3] as const).slice(0, read));
		expect(JSON.stringify(items)).not.toContain("Non-public title");
	}
	setMember("one", "beta", { read: 3, contribute: 0 });
	setMember("one", "alpha", { read: 3, contribute: 1 });
	expect(visible(reader).map(i => i.text)).toEqual(["Active: Release"]);
	expect(excerpts(writer)).toEqual([]);
	expect(() => publish(writer, "finding", "Not allowed", "a")).toThrow();
	setMember("one", "alpha", null);
	expect(visible(reader)).toEqual([]);
	expect(spaces()[0]!.members.alpha).toBeUndefined();
});

test("registry identity defeats forged space bindings, and archive hides an existing source", () => {
	createSpace("two", "Second");
	for (const agent of ["alpha", "beta"]) setMember("two", agent, { read: 3, contribute: 3 });
	const other = createChat("beta", "", "Elsewhere", "two");
	for (const scope of ["", "private"]) {
		const hidden = createChat("alpha", "", "Invisible", scope);
		publish({ ...hidden, scope: "one" }, "summary", "Never shared", "cursor");
		expect(() => publish(hidden, "finding", "Never shared", "finding")).toThrow();
	}
	publish(writer, "finding", "First space only", "fact");
	expect(visible(other)).toEqual([]);
	expect(visible({ ...other, scope: "one" })).toEqual([]);
	expect(visible(reader).map(i => i.text)).toEqual(["First space only"]);
	updateChat(writer.agent, writer.id, { archived: true });
	expect(visible(reader)).toEqual([]);
});

test("automatic activity and marked findings are not a transcript feed; overrides and observation retries", () => {
	setMode("one", "automatic");
	publish(writer, "summary", "Unmarked", "cursor");
	publish(writer, "activity", "", "turn");
	publish(writer, "finding", "Owner marked", "manual");
	expect(visible(reader).map(p => p.text).sort()).toEqual(["Active", "Owner marked"]);
	setMember("one", "alpha", { read: 0, contribute: 2, mode: "curated" });
	publish(writer, "summary", "Curated", "cursor2");
	publish(writer, "summary", "Curated", "cursor2");
	const summaries = visible(reader).filter(i => i.kind === "summary");
	expect(summaries.map(i => i.text)).toEqual(["Curated"]);
	const item = summaries[0]!;
	decide(item.id, "retract", item.revision);
	publish(writer, "summary", "Curated", "cursor2");
	expect(visible(reader).some(i => i.kind === "summary")).toBe(false);
});

test("approval binds the exact revision; rejection and revocation invalidate queued work", () => {
	setMode("one", "approval");
	publish(writer, "activity", "", "turn1");
	publish(writer, "activity", "", "turn2");
	expect(publications("one").map(p => p.status)).toEqual(["pending"]);
	publish(writer, "finding", "Proposal", "fact");
	const old = publications("one")[0]!;
	publish(writer, "finding", "Final decision", "fact", old);
	const current = publications("one")[0]!;
	expect(visible(reader)).toEqual([]);
	expect(() => decide(old.id, "approve", old.revision)).toThrow();
	expect(() => decide(current.id, "approve", old.revision)).toThrow();
	decide(current.id, "approve", current.revision);
	expect(visible(reader).map(p => p.text)).toEqual(["Final decision"]);
	publish(writer, "finding", "Changed again", "fact", current);
	expect(visible(reader)).toEqual([]);
	const edit = publications("one")[0]!;
	decide(edit.id, "reject", edit.revision);
	publish(writer, "finding", "Changed again", "fact");
	expect(() => decide(edit.id, "approve", edit.revision)).toThrow();
	const pending = publications("one").find(i => i.status === "pending")!;
	setMember("one", "alpha", null);
	setMember("one", "alpha", { read: 0, contribute: 3 });
	expect(() => decide(pending.id, "approve", pending.revision)).toThrow();
	expect(visible(reader)).toEqual([]);
});

test("finding retries are scoped to the origin, and edits cannot overwrite a newer decision", () => {
	publish(writer, "finding", "Blue cover", "first");
	const first = publications("one")[0]!;
	publish(writer, "finding", "Blue cover", "first");
	publish(writer, "finding", "Blue cover", "another");
	expect(visible(reader)).toEqual([first]);
	expect(() => publish(writer, "finding", "Orange cover", "first")).toThrow("Edit finding");
	const second = createChat("alpha", "", "Independent", "one");
	publish(second, "finding", "Blue cover", "first");
	expect(visible(reader).map(p => p.sessionId).sort()).toEqual([writer.id, second.id].sort());
	publish(writer, "finding", "Green cover", "other");
	expect(() => publish(writer, "finding", "Green cover", "first", first)).toThrow("already exists");
	publish(writer, "finding", "Orange cover", "first", first);
	publish(writer, "finding", "Blue cover", "another");
	expect(() => publish(writer, "finding", "Different", "another")).toThrow("Edit finding");
	expect(() => publish(writer, "finding", "Stale", "first", first)).toThrow("changed");
	const current = visible(reader).find(p => p.text === "Orange cover")!;
	decide(current.id, "retract", current.revision);
	expect(() => publish(writer, "finding", "Stale", "first", current)).toThrow("changed");
	publish(writer, "finding", "Orange cover", "first");
	expect(visible(reader).map(p => p.text).sort()).toEqual(["Blue cover", "Green cover"]);
});

test("simultaneous independent previews publish one finding", async () => {
	const workers = Array.from({ length: 6 }, (_, i) => Bun.spawn([process.execPath, "-e", `
		import { publish } from "./src/sessions/spaces";
		publish(${JSON.stringify(writer)}, "finding", "Replication n=1000", "preview-${i}");
	`], { env: process.env, stdout: "ignore", stderr: "inherit" }));
	expect(await Promise.all(workers.map(w => w.exited))).toEqual([0, 0, 0, 0, 0, 0]);
	expect(visible(reader).map(p => p.text)).toEqual(["Replication n=1000"]);
});

test("existing space catalogs keep their approvals and support corrections after upgrade", () => {
	publish(writer, "finding", "First", "paper");
	const first = visible(reader)[0]!;
	const db = new Database(path.join(root, "spaces.sqlite"));
	try { db.run("DROP TABLE finding_history; DROP TABLE finding_retries; PRAGMA user_version=2"); } finally { db.close(); }
	expect(visible(reader)).toEqual([first]);
	publish(writer, "finding", "Revised", "paper", first);
	expect(visible(reader).map(p => p.text)).toEqual(["Revised"]);
});

test("statistical prose stays intact while mixed assignments and private material stay withheld", () => {
	const text = "Trial (n=1000, p = .05), mean=-2.4e-3; SD=0.4 and r=+0.9.";
	validateTopic("alpha", text);
	publish(writer, "finding", text, "analysis");
	expect(visible(reader)[0]?.text).toBe(text);
	for (const unsafe of ["n=1000abc", "n=1000.extra", "TOKEN=1234", "db_password=1000", "OTHER_VAR=42", "code=123", "n=1000 and orchid-fixture", "p=.05 and key: 123", "n=1000; x=private"]) {
		expect(() => publish(writer, "finding", unsafe, "blocked")).toThrow("Withheld");
		expect(() => validateTopic("alpha", unsafe)).toThrow();
	}
	expect(publications("one").map(p => p.text)).toEqual([text]);
});

test("sensitive or multiline labels are refused before changing a public topic", () => {
	expect(() => validateTopic("alpha", "Planning orchid-fixture")).toThrow();
	expect(() => validateTopic("alpha", "Planning\nHidden line")).toThrow();
	expect(() => validateTopic("alpha", "Planning\tHidden column")).toThrow();
});

test("stale public labels and disallowed summaries cannot be approved; archived bots stop sharing", () => {
	setMode("one", "approval");
	publish(writer, "activity", "", "journal-entry");
	const activity = publications("one")[0]!;
	expect(activity.source).not.toContain("journal-entry");
	updateChat("alpha", writer.id, { topic: "Changed" });
	expect(() => decide(activity.id, "approve", activity.revision)).toThrow();
	publish(writer, "summary", "Previously allowed", "cursor");
	const summary = publications("one")[0]!;
	setMode("one", "automatic");
	expect(() => decide(summary.id, "approve", summary.revision)).toThrow();
	publish(writer, "finding", "Available", "fact");
	expect(visible(reader).map(i => i.text)).toEqual(["Available"]);
	const file = process.env.OMP_BOTS_CONFIG!;
	const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
	cfg.agents.alpha.archived = true;
	fs.writeFileSync(file, JSON.stringify(cfg));
	expect(visible(reader)).toEqual([]);
	expect(() => publish(writer, "finding", "Archived", "second")).toThrow();
});

test("only unambiguous committed original messages can be selected and approved", () => {
	setMode("one", "approval");
	fs.mkdirSync(path.join(root, "Alpha"));
	fs.writeFileSync(path.join(root, "Alpha/SOUL.md"), "Privileged identity line");
	const file = writeSession(root, writer.id, root, [
		userText("original", " Exact wording "), agentText("reply", "Decision"), toolText("tool", "read", "Raw result"),
		userText("fake", "Synthetic", { synthetic: true }), userText("agent", "Injected", { attribution: "agent" }),
		userText("env", "Use orchid-fixture"), userText("soul", "Privileged identity line"), userText("secret", "password: example"),
		userText("dup", "One"), userText("dup", "Two"), msg("hidden", { role: "developer", content: "Hidden" }),
	]);
	fs.appendFileSync(file, JSON.stringify(userText("partial", "Still writing")));
	updateChat("alpha", writer.id, { file });
	expect(excerpts(writer)).toEqual([{ id: "original", text: " Exact wording " }, { id: "reply", text: "Decision" }]);
	expect(() => publish(writer, "excerpt", "Edited", "original")).toThrow();
	publish(writer, "excerpt", "Decision", "reply");
	const item = publications("one")[0]!;
	fs.writeFileSync(file, sessionText("different", root, [agentText("reply", "Decision")]));
	expect(excerpts(writer)).toEqual([]);
	expect(() => decide(item.id, "approve", item.revision)).toThrow();
	expect(visible(reader)).toEqual([]);
});

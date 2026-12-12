/**
 * Privacy tools (design v2 §9.7): inspect-staged blocks planted deny-list
 * strings and binary blobs, path checks fail closed, redaction.
 * Run: bun test research/hindsight/tools
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { allowedPath, inspect } from "./inspect-staged";
import { assertPrivate, ensurePrivateDir, PrivacyError, privatePath, repoRoot } from "./paths";
import { parseDenyList, redact } from "./redact";

// Fictional deny entries (the real list lives only under P/privacy/).
const DENY_TEXT = "# test list\nhost:gw.corvid-lab.invalid\nPROJECT-ZEPHYRINE\nre:\\bowner-[a-z]+-name\\b\n";
const deny = parseDenyList(DENY_TEXT);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hsr-inspect-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const enc = (s: string) => new TextEncoder().encode(s);

describe("inspect-staged", () => {
	test("allowlist", () => {
		expect(allowedPath("src/brain/rerank.ts")).toBe(true);
		expect(allowedPath("tests/unit/x.test.ts")).toBe(true);
		expect(allowedPath("research/hindsight/harness/run.ts")).toBe(true);
		expect(allowedPath("research/hindsight/private/x.json")).toBe(false);
		expect(allowedPath("research/other/x.ts")).toBe(false);
		expect(allowedPath("package.json")).toBe(true);
		expect(allowedPath("bun.lock")).toBe(true);
		expect(allowedPath("README.md")).toBe(false);
	});

	test("pure check: deny strings (any case, regex), binary, size, message", () => {
		const f = inspect(
			[
				{ path: "research/hindsight/a.ts", mode: "100644", content: enc("const x = 'project-zephyrine notes';") },
				{ path: "research/hindsight/b.ts", mode: "100644", content: enc("see https://gw.corvid-lab.invalid/api") },
				{ path: "research/hindsight/c.ts", mode: "100644", content: enc("by owner-jane-name today") },
				{ path: "research/hindsight/d.bin", mode: "100644", content: new Uint8Array([0x89, 0x50, 0x00, 0x01]) },
				{ path: "research/hindsight/e.txt", mode: "100644", content: new Uint8Array([0xff, 0xfe, 0x41]) },
				{ path: "research/hindsight/f.ts", mode: "100644", content: enc("x".repeat(200 * 1024 + 1)) },
				{ path: "research/hindsight/ok.ts", mode: "100644", content: enc("export const ok = 1;\n") },
			],
			deny,
			"add PROJECT-ZEPHYRINE fixtures",
		);
		const by = (p: string) => f.filter(x => x.path === p).map(x => x.problem);
		expect(by("research/hindsight/a.ts")[0]).toContain("deny-list entry in content");
		expect(by("research/hindsight/b.ts")[0]).toContain("gw.corvid-lab.invalid");
		expect(by("research/hindsight/c.ts").length).toBe(1);
		expect(by("research/hindsight/d.bin")).toContain("binary blob (NUL byte)");
		expect(by("research/hindsight/e.txt")).toContain("binary blob (invalid UTF-8)");
		expect(by("research/hindsight/f.ts")[0]).toContain("over 200 KB");
		expect(by("research/hindsight/ok.ts")).toEqual([]);
		expect(by("(commit message)").length).toBe(1);
	});

	test("a deny string hidden in a binary blob is still found", () => {
		const bytes = new Uint8Array([0, 1, 2, ...enc("PROJECT-ZEPHYRINE"), 0]);
		const f = inspect([{ path: "research/hindsight/x.bin", mode: "100644", content: bytes }], deny);
		expect(f.map(x => x.problem).some(p => p.startsWith("deny-list entry"))).toBe(true);
	});

	test("CLI on a real index blocks a planted deny string and a binary blob, passes a clean one", () => {
		const repo = path.join(tmp, "repo");
		fs.mkdirSync(path.join(repo, "research/hindsight"), { recursive: true });
		const git = (...a: string[]) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
		git("init", "-q");
		git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root");
		const denyFile = path.join(tmp, "deny.txt");
		fs.writeFileSync(denyFile, DENY_TEXT);
		const cli = path.join(import.meta.dir, "inspect-staged.ts");
		const run = (...a: string[]) => spawnSync("bun", [cli, "--repo", repo, "--deny", denyFile, "--quiet", ...a], { encoding: "utf8" });

		fs.writeFileSync(path.join(repo, "research/hindsight/clean.ts"), "export const a = 1;\n");
		git("add", "research/hindsight/clean.ts");
		const clean = run("--message", "clean change");
		expect(clean.status).toBe(0);
		expect(clean.stdout).toContain("research/hindsight/clean.ts");

		fs.writeFileSync(path.join(repo, "research/hindsight/leak.ts"), "// talks about Project-Zephyrine\n");
		fs.writeFileSync(path.join(repo, "research/hindsight/blob.bin"), new Uint8Array([1, 0, 2, 3]));
		git("add", ".");
		const blocked = run("--message", "more");
		expect(blocked.status).toBe(1);
		expect(blocked.stderr).toContain("leak.ts: deny-list entry in content: PROJECT-ZEPHYRINE");
		expect(blocked.stderr).toContain("blob.bin: binary blob (NUL byte)");

		// Worktree mode (the eval commit namespace uses a private index).
		const wt = run("--message", "x", "--paths", "research/hindsight/clean.ts", "research/hindsight/blob.bin");
		expect(wt.status).toBe(1);
		expect(wt.stderr).toContain("blob.bin: binary blob");

		// Missing deny list fails closed.
		const noDeny = spawnSync("bun", [cli, "--repo", repo, "--deny", path.join(tmp, "absent.txt"), "--quiet"], { encoding: "utf8" });
		expect(noDeny.status).toBe(2);
	});
});

describe("paths", () => {
	test("accepts paths under P, rejects P itself, outside, the checkout and symlink escapes", () => {
		const dir = ensurePrivateDir(privatePath("tmp", `1a-paths-${crypto.randomUUID().slice(0, 8)}`));
		try {
			expect(assertPrivate(path.join(dir, "new", "file.json")).startsWith(dir)).toBe(true);
			expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
			expect(() => assertPrivate(privatePath("..", "x"))).toThrow(PrivacyError);
			expect(() => assertPrivate(os.tmpdir())).toThrow(PrivacyError);
			expect(() => assertPrivate(path.join(repoRoot(), "research", "x.json"))).toThrow(PrivacyError);
			fs.symlinkSync(repoRoot(), path.join(dir, "escape"));
			expect(() => assertPrivate(path.join(dir, "escape", "out.json"))).toThrow(PrivacyError);
			fs.symlinkSync(os.tmpdir(), path.join(dir, "escape2"));
			expect(() => assertPrivate(path.join(dir, "escape2", "deep", "out.json"))).toThrow(PrivacyError);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("redact", () => {
	test("secrets and deny-list hosts", () => {
		const input = [
			"token glpat-AbCdEfGhIjKlMnOpQrSt12 and sk-ant-api03-abcdefghijklmnopqrstuv",
			"jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
			"clone https://bot:s3cretPass@gw.corvid-lab.invalid/group/repo.git",
			"GITLAB_TOKEN=abcd1234efgh",
			"Authorization: Bearer abcdefghijklmnop123",
			"-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2E\n-----END OPENSSH PRIVATE KEY-----",
			"plain words stay",
		].join("\n");
		const r = redact(input, deny);
		expect(r.text).not.toContain("glpat-AbCd");
		expect(r.text).not.toContain("sk-ant-api03");
		expect(r.text).not.toContain("eyJhbGci");
		expect(r.text).not.toContain("s3cretPass");
		expect(r.text).not.toContain("abcd1234efgh");
		expect(r.text).not.toContain("abcdefghijklmnop123");
		expect(r.text).not.toContain("AAAAB3NzaC1yc2E");
		expect(r.text).not.toContain("corvid-lab");
		expect(r.text).toContain("https://bot:[REDACTED]@gitlab.example/group/repo.git");
		expect(r.text).toContain("plain words stay");
		expect(redact(r.text, deny).text).toBe(r.text);
	});
});

/**
 * Private-path checks used by every research writer (design v2 §1.2, §9.7).
 *
 * P (private root) defaults to `~/.local/state/omp-bots-research`; the
 * environment variable `HSR_PRIVATE_ROOT` may point elsewhere (tests), but the
 * same rules hold: an output path is accepted only when its real path (symlinks
 * resolved, including those of not-yet-existing parents) lies strictly inside
 * realpath(P) and not inside realpath(R), the public repository checkout this
 * file belongs to. Every directory created here is mode 0700, every file 0600,
 * and the process umask is set to 077 on import.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.umask(0o077);

export class PrivacyError extends Error {
	override name = "PrivacyError";
}

/** Real path of `p`, resolving the deepest existing ancestor and appending the rest. */
export function realpathLoose(p: string): string {
	const abs = path.resolve(p);
	const rest: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			const real = fs.realpathSync(cur);
			return rest.length ? path.join(real, ...rest.reverse()) : real;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
			const parent = path.dirname(cur);
			if (parent === cur) return abs;
			rest.push(path.basename(cur));
			cur = parent;
		}
	}
}

function inside(child: string, root: string): boolean {
	return child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Public repository root R (the checkout containing this file). */
export function repoRoot(): string {
	return realpathLoose(path.join(import.meta.dir, "..", "..", ".."));
}

/** Private root P (real path). Fails when P would lie inside R. */
export function privateRoot(): string {
	const raw = process.env.HSR_PRIVATE_ROOT || path.join(os.homedir(), ".local", "state", "omp-bots-research");
	if (!path.isAbsolute(raw)) throw new PrivacyError(`private root must be absolute: ${raw}`);
	const p = realpathLoose(raw);
	if (inside(p, repoRoot()) || inside(repoRoot(), p)) throw new PrivacyError(`private root overlaps the public checkout: ${p}`);
	return p;
}

/**
 * `p` (absolute, or relative to P) checked: real path strictly under P and not
 * under R. Returns the real path. Throws PrivacyError otherwise.
 */
export function assertPrivate(p: string): string {
	const root = privateRoot();
	const real = realpathLoose(path.isAbsolute(p) ? p : path.join(root, p));
	if (real === root || !inside(real, root)) throw new PrivacyError(`not under the private root: ${p} (real ${real})`);
	if (inside(real, repoRoot())) throw new PrivacyError(`inside the public checkout: ${p} (real ${real})`);
	return real;
}

/** `P/<segments…>` checked. */
export function privatePath(...segments: string[]): string {
	return assertPrivate(path.join(privateRoot(), ...segments));
}

/** mkdir -p (mode 0700) of a checked private directory; returns its real path. */
export function ensurePrivateDir(p: string): string {
	const real = assertPrivate(p);
	fs.mkdirSync(real, { recursive: true, mode: 0o700 });
	return assertPrivate(real);
}

/** Write a file (mode 0600) at a checked private path, creating its directory. */
export function writePrivate(p: string, data: string | Uint8Array): string {
	const real = assertPrivate(p);
	ensurePrivateDir(path.dirname(real));
	fs.writeFileSync(real, data, { mode: 0o600 });
	return real;
}

/** Append to a file (mode 0600) at a checked private path. */
export function appendPrivate(p: string, data: string): string {
	const real = assertPrivate(p);
	ensurePrivateDir(path.dirname(real));
	fs.appendFileSync(real, data, { mode: 0o600 });
	return real;
}

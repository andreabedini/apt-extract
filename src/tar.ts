/**
 * Reading and extracting the tar stream inside a .deb.
 *
 * The parsing is node-tar's. tar has enough dialects — v7, pre-POSIX ustar, GNU
 * long names, pax extended headers, base-256 numeric fields — that a second
 * parser would mostly be a source of new bugs. Only its `Parser` is used: it
 * reads a plain tar and decompresses nothing, because `compress.ts` already
 * has. `debformat.test.ts` is the floor for what it accepts and refuses; the
 * differential against `dpkg-deb -x` over real packages is the ceiling.
 *
 * The parser runs strict. Each thing it would otherwise only warn about — a
 * header checksum failure, a missing path or link target, input that stops
 * mid-entry — is something GNU tar also rejects, which makes `dpkg-deb -x`
 * fail. Warning and carrying on would install part of a package.
 *
 * The *writing* is ours, because node-tar's extractor is deliberately safer
 * than a package installer is allowed to be. It drops setuid and setgid bits,
 * and it rewrites absolute symlink targets, so a package would install and then
 * quietly not work — `chrome-sandbox`, in every Electron .deb, is exactly that
 * file. It also refuses to create a symlink whose target passes through another
 * symlink, which is the ordinary shape of a versioned framework and costs you
 * three real symlinks in, say, GNUstep's libnetclasses0. So entries are parsed
 * by node-tar and placed by us: faithfully, and inside a directory they are not
 * allowed to leave.
 *
 * What that containment means here, concretely:
 *
 *   - absolute paths and `..` components are refused, not stripped. GNU tar
 *     strips them and carries on; for a program whose failures are fatal, a
 *     .deb containing one is a .deb to stop on.
 *   - nothing is written through a symlink. Every parent directory is one this
 *     code created, and an entry that would land on an existing symlink has it
 *     removed first — so a package cannot plant a link and write through it on
 *     a later entry.
 *   - hard links must resolve inside the tree.
 *   - device nodes and fifos are refused. Nothing belonging under <dest>/<pkg>
 *     needs one, and creating them needs privileges this program never takes.
 */

import {
	chmodSync,
	closeSync,
	linkSync,
	lstatSync,
	lutimesSync,
	mkdirSync,
	openSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { type EntryData, type ParseEvent, Parser } from "tar";

/**
 * The parser's events for a tar stream, in order.
 *
 * Read it to the end. Leaving early cancels `src`, and xz-decompress throws
 * from its cancel; only a refusal, already an error, may stop partway.
 */
async function* parse(src: ReadableStream<Uint8Array>): AsyncGenerator<ParseEvent> {
	const parser = new Parser({ strict: true });
	// A body event is a view into the chunk last pushed, so each event is
	// handled before the parser is asked for the next one or given more input.
	for await (const chunk of src) {
		parser.push(chunk);
		for (let ev = parser.next(); ev; ev = parser.next()) yield ev;
	}
	parser.end();
	for (let ev = parser.next(); ev; ev = parser.next()) yield ev;
}

/** A regular file whose body is arriving. */
type Open = { fd: number; path: string; mode: number; mtime?: Date };

/** Place every entry of `src` under `into`. Throws on the first refusal. */
export async function extractTar(src: ReadableStream<Uint8Array>, into: string): Promise<void> {
	const root = resolve(into);
	mkdirSync(root, { recursive: true });

	/** Directories this code made, so ancestors aren't re-checked per entry. */
	const ours = new Set<string>([root]);
	/** Applied at the end: writing a child bumps the mtime of its directory. */
	const dirTimes = new Map<string, Date>();
	let open: Open | undefined;

	try {
		for await (const ev of parse(src)) {
			if (ev.type === "entry") {
				if (!ev.entry.ignore) open = place(root, ours, dirTimes, ev.entry);
			} else if (ev.type === "body") {
				if (open) writeAll(open.fd, ev.data);
			} else if (ev.type === "entryEnd" && open) {
				const done = open;
				open = undefined;
				closeSync(done.fd);
				// chmod after the write: the open() mode is masked by the umask, and
				// setuid is exactly the bit a package needs kept.
				chmodSync(done.path, done.mode);
				if (done.mtime) utimesSync(done.path, done.mtime, done.mtime);
			}
		}
	} finally {
		if (open) closeSync(open.fd);
	}

	for (const [dir, mtime] of dirTimes) utimesSync(dir, mtime, mtime);
}

/**
 * The contents of one file in a tar, or null if it holds no such file. The
 * whole archive is read, not just up to the file: one that is damaged further
 * on is refused here as it would be when unpacked.
 */
export async function readTarEntry(src: ReadableStream<Uint8Array>, want: string): Promise<string | null> {
	let found: string | null = null;
	let chunks: Uint8Array[] | undefined;
	for await (const ev of parse(src)) {
		if (ev.type === "entry") {
			if (found === null && !ev.entry.ignore && ev.entry.path.replace(/^\.\//, "") === want) chunks = [];
		} else if (ev.type === "body") {
			// Copied: the parser reuses the chunk this is a view into.
			chunks?.push(ev.data.slice());
		} else if (ev.type === "entryEnd" && chunks) {
			found = Buffer.concat(chunks).toString("utf8");
			chunks = undefined;
		}
	}
	return found;
}

function writeAll(fd: number, data: Uint8Array): void {
	for (let off = 0; off < data.length; ) off += writeSync(fd, data, off, data.length - off);
}

/**
 * Put one entry in place, in the tar's own order: a directory exists before
 * its children are written, and a hard link's target before the link. Returns
 * the open file when the entry has a body to write.
 */
function place(root: string, ours: Set<string>, dirTimes: Map<string, Date>, entry: EntryData): Open | undefined {
	const rel = entry.path;
	const type = entry.type;
	const target = safeJoin(root, rel);
	const mtime = entry.mtime;

	if (type === "Directory") {
		if (target !== root) {
			makeDir(root, ours, target);
			chmodSync(target, entry.mode ?? 0o755);
		}
		if (mtime) dirTimes.set(target, mtime);
		return undefined;
	}

	if (type === "CharacterDevice" || type === "BlockDevice" || type === "FIFO") {
		throw new Error(`refusing ${rel}: a .deb installed this way may not contain device nodes or fifos`);
	}

	makeDir(root, ours, dirname(target));
	// An earlier entry may have left a symlink exactly here; writing to it would
	// write through it. Remove whatever is there before creating anything.
	rmSync(target, { force: true });

	if (type === "SymbolicLink") {
		// The target is data, recorded as the package wrote it and never followed.
		symlinkSync(String(entry.linkpath), target);
		// lutimes, not utimes: the link's own mtime, not that of whatever it
		// points at — which may not have been written yet.
		if (mtime) lutimesSync(target, mtime, mtime);
		return undefined;
	}

	if (type === "Link") {
		// Every earlier entry is complete on disk by now, so this links what GNU
		// tar would link: the file as it stands at this point in the archive.
		linkSync(safeJoin(root, String(entry.linkpath)), target);
		return undefined;
	}

	if (type !== "File" && type !== "ContiguousFile") {
		throw new Error(`refusing ${rel}: unsupported tar entry type ${type}`);
	}

	// "wx": the path was just cleared, and an exclusive create cannot follow a
	// symlink that something put there since.
	return { fd: openSync(target, "wx", 0o600), path: target, mode: entry.mode ?? 0o644, mtime };
}

/** Create a directory and any missing parent, refusing to walk through a symlink. */
function makeDir(root: string, ours: Set<string>, dir: string): void {
	if (ours.has(dir)) return;
	const parent = dirname(dir);
	if (parent !== dir && parent.startsWith(root)) makeDir(root, ours, parent);

	try {
		const st = lstatSync(dir);
		if (st.isSymbolicLink()) throw new Error(`refusing to write through the symlink ${dir.slice(root.length + 1)}`);
		if (!st.isDirectory()) rmSync(dir, { force: true, recursive: true });
		else {
			ours.add(dir);
			return;
		}
	} catch (e: any) {
		if (e?.code !== "ENOENT") throw e;
	}
	mkdirSync(dir, { recursive: false, mode: 0o755 });
	ours.add(dir);
}

/**
 * Resolve an archive path against the root, refusing anything that leaves it.
 * Rejecting beats stripping: `dpkg-deb -x` hands `../../etc/passwd` to GNU tar,
 * which quietly turns it into `etc/passwd` and installs it.
 */
function safeJoin(root: string, path: string): string {
	const norm = path.replace(/\/+$/, "");
	if (norm === "" || norm === ".") return root;
	if (norm.startsWith("/")) throw new Error(`refusing ${path}: absolute paths are not allowed in a .deb`);
	if (norm.split("/").some((s) => s === "..")) throw new Error(`refusing ${path}: it points outside the package`);

	const full = join(root, norm);
	if (full !== root && !full.startsWith(root + sep)) throw new Error(`refusing ${path}: it points outside the package`);
	return full;
}

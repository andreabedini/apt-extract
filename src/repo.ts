/**
 * Reading an apt repository, with the chain of trust intact at every hop:
 * the signature vouches for the Release, the Release vouches for the package
 * index, and the index vouches for the .deb.
 */

import { $ } from "bun";
import { join } from "node:path";
import { parseControl, parseRelease, type Release, type Stanza } from "./control.ts";
import { checkClearsigned, verifyDetached } from "./gpg.ts";
import { die, get, sha256 } from "./util.ts";
import { compareVersions } from "./version.ts";

/** Where a package lives: the coordinates from a sources.list "deb" line, plus arch. */
export type RepoRef = {
	/** base URL, no trailing slash */
	url: string;
	suite: string;
	component: string;
	arch: string;
};

export type Trust = { fingerprint: string; keyring?: string };

/** Fetch the suite's Release, verify its signature, and reject an expired index. */
export async function fetchRelease(ref: RepoRef, trust: Trust, work: string): Promise<Release> {
	const rel = parseRelease(await verifiedReleaseBody(`${ref.url}/dists/${ref.suite}`, trust, work));

	const validUntil = rel.fields.get("Valid-Until");
	if (validUntil && new Date(validUntil) < new Date()) {
		die(`the repository index expired on ${validUntil} — refusing to trust a stale index`);
	}
	return rel;
}

/**
 * The signed Release body: InRelease, clearsigned, where the repository has
 * one, and otherwise Release with its detached Release.gpg, as apt does. The
 * two are equally strong: either way gpg checks the bytes on disk and the
 * signer is held to the pin.
 *
 * Two things send us to the detached form: a 404 for InRelease, and an
 * InRelease whose signature is bad. The second is a publisher's mistake that
 * happens in practice (a binary-mode signature over the wrong bytes, wrapped in
 * a clearsign frame) while Release.gpg is fine. Falling back on it gives an
 * attacker nothing: anyone who can corrupt InRelease can make it a 404, which
 * already sends us here, and the detached form is held to the same pin and the
 * same Valid-Until. Only the detached form's own bytes are parsed.
 *
 * Nothing else falls back. A failure to fetch InRelease other than a 404 is not
 * a hint about layout, and a missing key or an unexpected signer is about the
 * keys, so the detached form would only say it again.
 */
async function verifiedReleaseBody(dist: string, trust: Trust, work: string): Promise<string> {
	const res = await fetch(`${dist}/InRelease`);
	if (res.ok) {
		const path = join(work, "InRelease");
		await Bun.write(path, new Uint8Array(await res.arrayBuffer()));
		const r = await checkClearsigned(path, trust.fingerprint, trust.keyring);
		if ("body" in r) return r.body;
		if (r.failure.kind !== "bad") die(r.failure.message);
		console.error(`warning: ${r.failure.message}\n  trying Release + Release.gpg, held to the same key`);
		return verifiedDetached(dist, trust, work, "InRelease has a bad signature");
	}
	if (res.status !== 404) die(`GET ${dist}/InRelease -> ${res.status} ${res.statusText}`);
	return verifiedDetached(dist, trust, work);
}

/** Release and its detached Release.gpg, and `why` we are here if it is not a 404. */
async function verifiedDetached(dist: string, trust: Trust, work: string, why?: string): Promise<string> {
	const data = join(work, "Release");
	const sig = join(work, "Release.gpg");
	for (const [name, path] of [
		["Release", data],
		["Release.gpg", sig],
	] as const) {
		const res = await fetch(`${dist}/${name}`);
		if (!res.ok) {
			die(`${why ? `${why}, and ` : ""}GET ${dist}/${name} -> ${res.status} ${res.statusText}`);
		}
		await Bun.write(path, new Uint8Array(await res.arrayBuffer()));
	}
	return verifyDetached(sig, data, trust.fingerprint, trust.keyring);
}

/**
 * Fetch the package index the signed Release vouches for, preferring the
 * compressed one, and check it against the hash from that Release.
 */
export async function fetchPackages(rel: Release, ref: RepoRef): Promise<Stanza[]> {
	const name = [`${ref.component}/binary-${ref.arch}/Packages.gz`, `${ref.component}/binary-${ref.arch}/Packages`].find(
		(c) => rel.hashes.has(c),
	);
	if (!name) {
		const present = [...rel.hashes.keys()].filter((k) => k.includes("binary-"));
		die(
			`the signed Release lists no index for ${ref.component}/${ref.arch}.\n` +
				`  it has: ${present.join(", ") || "(nothing)"}`,
		);
	}
	const want = rel.hashes.get(name)!;

	const raw = new Uint8Array(await (await get(`${ref.url}/dists/${ref.suite}/${name}`)).arrayBuffer());
	if (raw.byteLength !== want.size) die(`${name}: got ${raw.byteLength} bytes, Release says ${want.size}`);
	const got = sha256(raw);
	if (got !== want.sha256) die(`${name}: sha256 mismatch\n  expected ${want.sha256}\n  got      ${got}`);

	const bytes = name.endsWith(".gz") ? Bun.gunzipSync(raw) : raw;
	return parseControl(new TextDecoder().decode(bytes));
}

/** Asked once: the answer cannot change while we run, and each miss costs a spawn. */
let dpkgPresent: Promise<boolean> | undefined;
function haveDpkg(): Promise<boolean> {
	dpkgPresent ??= $`dpkg --version`
		.quiet()
		.nothrow()
		.then((r) => r.exitCode === 0);
	return dpkgPresent;
}

/** The stanzas for one binary package on one architecture, oldest version first. */
export async function versionsOf(index: Stanza[], pkg: string, arch: string): Promise<Stanza[]> {
	const sorted = index
		.filter((p) => p.get("Package") === pkg && p.get("Architecture") === arch)
		.sort((a, b) => compareVersions(a.get("Version") ?? "", b.get("Version") ?? ""));

	// dpkg is the authority on version ordering, so where it is installed we ask
	// it whether the port in version.ts agrees. It is not a requirement: this
	// program is meant for machines that have no dpkg, and the standing check on
	// the port is vercmp.test.ts, which is differential against dpkg by design.
	if (await haveDpkg()) {
		for (let i = 1; i < sorted.length; i++) {
			const lo = sorted[i - 1]!.get("Version")!;
			const hi = sorted[i]!.get("Version")!;
			if ((await $`dpkg --compare-versions ${lo} le ${hi}`.quiet().nothrow()).exitCode !== 0) {
				die(`version ordering disagrees with dpkg: put ${lo} before ${hi}`);
			}
		}
	}
	return sorted;
}

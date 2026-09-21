// Negative tests: mirror a real signed apt repository locally and confirm the
// program refuses to proceed when the metadata has been tampered with, or when
// the signer is not the key that was pinned.
//
// These need a real repository, because a valid OpenPGP signature can't be
// fabricated. Point them at one with environment variables; without them the
// whole file skips:
//
//   APT_TEST_REPO=https://apt.example.com/some-app/stable \
//   APT_TEST_PACKAGE=some-app \
//   APT_TEST_FINGERPRINT=0123456789ABCDEF0123456789ABCDEF01234567 \
//   APT_TEST_KEY_URL=https://apt.example.com/key.asc \
//   bun test
//
// APT_TEST_KEY_URL is optional: without it the key is expected to already be in
// your default keyring. APT_TEST_ARCH defaults to amd64.
//
// A repository signs its Release either clearsigned, as InRelease, or detached,
// as Release + Release.gpg; many publish both. The signature tests run once for
// each form the repository serves, and the mirror serves only that form.
//
// Also needs gpg on PATH.

import { $ } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = process.env.APT_TEST_REPO;
const PKG = process.env.APT_TEST_PACKAGE;
const FPR = process.env.APT_TEST_FINGERPRINT;
const KEY_URL = process.env.APT_TEST_KEY_URL;
const ARCH = process.env.APT_TEST_ARCH ?? "amd64";

const configured = Boolean(REPO && PKG && FPR);
if (!configured) {
	console.log("tamper.test.ts: skipped (set APT_TEST_REPO, APT_TEST_PACKAGE, APT_TEST_FINGERPRINT to run)");
}

/** The signed Release as one form carries it: clearsigned, or a body and its detached signature. */
type Signed = { inrelease: string } | { release: string; releaseGpg: Uint8Array };
type Form = "InRelease" | "Release.gpg";

async function fetchIfPresent(url: string): Promise<Response | undefined> {
	const res = await fetch(url);
	return res.ok ? res : undefined;
}

// Fetched at load, not in beforeAll: which tests exist depends on which forms
// the repository serves.
const signed: Partial<Record<Form, Signed>> = {};
if (configured) {
	const dist = `${REPO}/dists/stable`;
	const inrelease = await fetchIfPresent(`${dist}/InRelease`);
	if (inrelease) signed.InRelease = { inrelease: await inrelease.text() };
	const release = await fetchIfPresent(`${dist}/Release`);
	const releaseGpg = await fetchIfPresent(`${dist}/Release.gpg`);
	if (release && releaseGpg) {
		signed["Release.gpg"] = {
			release: await release.text(),
			releaseGpg: new Uint8Array(await releaseGpg.arrayBuffer()),
		};
	}
	if (!signed.InRelease && !signed["Release.gpg"]) throw new Error(`${dist} serves neither InRelease nor Release.gpg`);
}
const forms: Form[] = ["InRelease", "Release.gpg"];

const work = mkdtempSync(join(tmpdir(), "tamper-"));
/** undefined means "use the default keyring" */
let keyring: string | undefined;
let packages: Uint8Array;

beforeAll(async () => {
	if (!configured) return;

	// The program never fetches keys, so hand it one via --keyring if asked.
	if (KEY_URL) {
		const asc = join(work, "key.asc");
		keyring = join(work, "key.gpg");
		await Bun.write(asc, await (await fetch(KEY_URL)).text());
		await $`gpg --dearmor --output ${keyring} ${asc}`.quiet();
	}

	packages = new Uint8Array(
		await (await fetch(`${REPO}/dists/stable/main/binary-${ARCH}/Packages.gz`)).arrayBuffer(),
	);
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Serve a mirror, run the program against it in --check mode, return its output. */
async function run(mirror: { signed: Signed; packages: Uint8Array }, fingerprint = FPR!, keys = keyring) {
	const files = new Map<string, string | Uint8Array>();
	if ("inrelease" in mirror.signed) {
		files.set("/dists/stable/InRelease", mirror.signed.inrelease);
	} else {
		files.set("/dists/stable/Release", mirror.signed.release);
		files.set("/dists/stable/Release.gpg", mirror.signed.releaseGpg);
	}
	files.set(`/dists/stable/main/binary-${ARCH}/Packages.gz`, mirror.packages);

	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname.replace(/^\/mirror/, "");
			const body = files.get(path);
			return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
		},
	});
	try {
		const proc = Bun.spawn(
			[
				"bun",
				join(import.meta.dir, "index.ts"),
				`http://127.0.0.1:${server.port}/mirror`,
				PKG!,
				"--fingerprint",
				fingerprint,
				"--arch",
				ARCH,
				"--check",
				...(keys ? ["--keyring", keys] : []),
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
		return { out, code: await proc.exited };
	} finally {
		await server.stop(true);
	}
}

/** The same document with a field inside the signed body changed. */
function tampered(s: Signed): Signed {
	const edit = (text: string) => {
		const bad = text.replace(/^(Codename:.*)$/m, "$1x");
		expect(bad).not.toBe(text);
		return bad;
	};
	return "inrelease" in s ? { inrelease: edit(s.inrelease) } : { ...s, release: edit(s.release) };
}

/** Whichever form the repository serves, for the tests that are about the index, not the signature. */
const any = () => (signed.InRelease ?? signed["Release.gpg"])!;

for (const form of forms) {
	const skip = !configured || !signed[form];

	test.skipIf(skip)(`${form}: a clean mirror is accepted`, async () => {
		const { out, code } = await run({ signed: signed[form]!, packages });
		expect(code).toBe(0);
		expect(out).toContain(`signed by ${FPR}`);
		expect(out).toMatch(/selected: {3}\S+/);
	});

	test.skipIf(skip)(`${form}: a modified Release body is rejected`, async () => {
		// Same signature, different content.
		const { out, code } = await run({ signed: tampered(signed[form]!), packages });
		expect(code).not.toBe(0);
		expect(out).toContain(`signature check failed for ${form}`);
	});

	test.skipIf(skip)(`${form}: a good signature from an unexpected key is rejected`, async () => {
		// The pin is what gives the signature meaning: right signature, wrong key.
		const other = "0000000000000000000000000000000000000000";
		const { out, code } = await run({ signed: signed[form]!, packages }, other);
		expect(code).not.toBe(0);
		expect(out).toContain(`not by the expected ${other}`);
	});

	test.skipIf(skip)(`${form}: a missing key is reported as something to import`, async () => {
		const empty = join(work, "empty.gpg");
		await Bun.write(empty, "");
		const { out, code } = await run({ signed: signed[form]!, packages }, FPR!, empty);
		expect(code).not.toBe(0);
		expect(out).toContain("not in");
		expect(out).toContain("gpg --import");
	});
}

test.skipIf(!configured)("a modified package index is rejected", async () => {
	// Valid signature, but the index it vouches for is not what we serve.
	const bad = new Uint8Array(packages);
	const last = bad.length - 1;
	bad[last] = (bad[last] ?? 0) ^ 0xff;
	const { out, code } = await run({ signed: any(), packages: bad });
	expect(code).not.toBe(0);
	expect(out).toMatch(/sha256 mismatch|got \d+ bytes/);
});

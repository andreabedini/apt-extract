// When InRelease is refused and Release + Release.gpg is tried instead.
//
// A bad InRelease signature is a publisher's mistake that happens: on
// 2026-12-19 the Claude Desktop repository served an InRelease whose signature
// was a binary-mode (sigclass 0x00) signature over Release with its final
// newline dropped, inside a clearsign frame, beside a Release.gpg that was fine.
// The program falls back on that, and only that.
//
// Unlike tamper.test.ts these need no real repository: two throwaway keys are
// made in a throwaway GNUPGHOME, so there is no network. Needs gpg on PATH.

import { $ } from "bun";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const work = mkdtempSync(join(tmpdir(), "fallback-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const signers = join(work, "signers");
mkdirSync(signers, { mode: 0o700 });
const g = (strings: TemplateStringsArray, ...v: Bun.ShellExpression[]) =>
	$(strings, ...v)
		.env({ ...process.env, GNUPGHOME: signers })
		.quiet();

async function makeKey(uid: string): Promise<string> {
	await g`gpg --batch --pinentry-mode loopback --passphrase ${""} --quick-gen-key ${uid} ed25519 sign never`;
	const colons = (await g`gpg --with-colons --list-keys ${uid}`).stdout.toString();
	return colons.split("\n").find((l) => l.startsWith("fpr:"))!.split(":")[9]!;
}
const pinned = await makeKey("pinned <pinned@invalid>");
const other = await makeKey("other <other@invalid>");

// The program is handed the public keys only, through --keyring.
const keyring = join(work, "keys.gpg");
await g`gpg --export --output ${keyring}`;

const RELEASE = "Origin: test\nSuite: stable\nCodename: stable\n";
const release = join(work, "Release");
await Bun.write(release, RELEASE);

async function sign(by: string, args: string[], input: string): Promise<Uint8Array> {
	const out = join(work, `sig-${crypto.randomUUID()}`);
	await g`gpg --batch --yes --local-user ${by} ${args} --output ${out} ${input}`;
	return new Uint8Array(await Bun.file(out).arrayBuffer());
}
const text = (b: Uint8Array) => new TextDecoder().decode(b);

const goodDetached = await sign(pinned, ["--detach-sign"], release);
const goodInRelease = text(await sign(pinned, ["--clearsign"], release));
const otherInRelease = text(await sign(other, ["--clearsign"], release));

/** The 2026-12-19 InRelease: a detached signature over the body minus its last newline, framed as a clearsign. */
const nofinal = join(work, "Release.nofinal");
await Bun.write(nofinal, RELEASE.slice(0, -1));
const badInRelease =
	`-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA512\n\n${RELEASE}` +
	text(await sign(pinned, ["--armor", "--detach-sign", "--digest-algo", "SHA512"], nofinal));

/** Serve dists/stable/<name> from `files`, 404 for anything else, and run --check against it. */
async function run(files: Record<string, string | Uint8Array>) {
	const asked: string[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const name = new URL(req.url).pathname.split("/dists/stable/")[1] ?? "";
			asked.push(name);
			const body = files[name];
			return body === undefined ? new Response("nope", { status: 404 }) : new Response(body);
		},
	});
	try {
		const home = mkdtempSync(join(work, "home-"));
		const proc = Bun.spawn(
			[
				"bun",
				join(import.meta.dir, "index.ts"),
				`http://127.0.0.1:${server.port}/mirror`,
				"some-app",
				"--fingerprint",
				pinned,
				"--arch",
				"amd64",
				"--check",
				"--keyring",
				keyring,
			],
			{ stdout: "pipe", stderr: "pipe", env: { ...process.env, GNUPGHOME: home } },
		);
		const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
		return { out, code: await proc.exited, asked };
	} finally {
		await server.stop(true);
	}
}

// Every run below that gets past the signature stops at the index: the Release
// lists none. "signed by" is printed only once a signature has been accepted.

test("a good InRelease is used, and Release.gpg is not asked for", async () => {
	const { out, asked } = await run({ InRelease: goodInRelease, Release: RELEASE, "Release.gpg": goodDetached });
	expect(out).toContain(`signed by ${pinned}`);
	expect(out).not.toContain("warning:");
	expect(asked[0]).toBe("InRelease");
	expect(asked).not.toContain("Release.gpg");
});

test("an InRelease with a bad signature falls back to a good Release.gpg", async () => {
	const { out, asked } = await run({ InRelease: badInRelease, Release: RELEASE, "Release.gpg": goodDetached });
	expect(out).toContain("warning: signature check failed for InRelease");
	expect(out).toContain(`signed by ${pinned}`);
	expect(asked.slice(0, 3)).toEqual(["InRelease", "Release", "Release.gpg"]);
});

test("a bad InRelease and a bad Release.gpg are refused", async () => {
	const { out, code } = await run({ InRelease: badInRelease, Release: `${RELEASE}x`, "Release.gpg": goodDetached });
	expect(code).not.toBe(0);
	expect(out).toContain("signature check failed for Release.gpg");
	expect(out).not.toContain("signed by");
});

test("a bad InRelease with nothing to fall back to is refused", async () => {
	const { out, code, asked } = await run({ InRelease: badInRelease });
	expect(code).not.toBe(0);
	expect(out).toContain("InRelease has a bad signature, and GET");
	expect(out).toContain("Release -> 404");
	expect(asked).toEqual(["InRelease", "Release"]);
});

test("an InRelease from an unexpected signer does not fall back", async () => {
	const { out, code, asked } = await run({ InRelease: otherInRelease, Release: RELEASE, "Release.gpg": goodDetached });
	expect(code).not.toBe(0);
	expect(out).toContain(`not by the expected ${pinned}`);
	expect(asked).toEqual(["InRelease"]);
});

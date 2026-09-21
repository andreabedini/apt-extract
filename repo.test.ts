// Which signed form of a suite's Release is fetched. InRelease comes first; a
// 404 for it, and only a 404, sends the program to Release + Release.gpg.
//
// Whether a signature is good is tamper.test.ts's business and needs a real
// repository. Here the mirror serves junk and the tests look at which paths
// were asked for and where the program stopped, so there is no network, no key
// and nothing to sign. gpg still runs, against an empty keyring in a throwaway
// home, and refuses the junk.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const work = mkdtempSync(join(tmpdir(), "repo-"));
const keyring = join(work, "empty.gpg");
await Bun.write(keyring, "");
afterAll(() => rmSync(work, { recursive: true, force: true }));

const JUNK = "not a signed document\n";

/** Serve dists/stable/<name> with the given status (body JUNK), and 404 elsewhere. */
async function run(routes: Record<string, number>) {
	const asked: string[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const name = new URL(req.url).pathname.split("/dists/stable/")[1] ?? "";
			asked.push(name);
			const status = routes[name] ?? 404;
			return new Response(status === 200 ? JUNK : "nope", { status });
		},
	});
	try {
		const proc = Bun.spawn(
			[
				"bun",
				join(import.meta.dir, "index.ts"),
				`http://127.0.0.1:${server.port}/mirror`,
				"some-app",
				"--fingerprint",
				"0123456789ABCDEF0123456789ABCDEF01234567",
				"--arch",
				"amd64",
				"--check",
				"--keyring",
				keyring,
			],
			{ stdout: "pipe", stderr: "pipe", env: { ...process.env, GNUPGHOME: work } },
		);
		const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
		return { out, code: await proc.exited, asked };
	} finally {
		await server.stop(true);
	}
}

test("InRelease is used when the repository has one", async () => {
	const { out, code, asked } = await run({ InRelease: 200, Release: 200, "Release.gpg": 200 });
	expect(code).not.toBe(0);
	expect(out).toContain("signature check failed for InRelease");
	expect(asked).toEqual(["InRelease"]);
});

test("a 404 for InRelease falls back to Release and Release.gpg", async () => {
	const { out, code, asked } = await run({ Release: 200, "Release.gpg": 200 });
	expect(code).not.toBe(0);
	expect(out).toContain("signature check failed for Release.gpg");
	expect(asked).toEqual(["InRelease", "Release", "Release.gpg"]);
});

test("any other failure fetching InRelease is fatal, not a fallback", async () => {
	const { out, code, asked } = await run({ InRelease: 500, Release: 200, "Release.gpg": 200 });
	expect(code).not.toBe(0);
	expect(out).toContain("InRelease -> 500");
	expect(asked).toEqual(["InRelease"]);
});

test("a Release without its signature is refused", async () => {
	const { out, code, asked } = await run({ Release: 200 });
	expect(code).not.toBe(0);
	expect(out).toContain("Release.gpg -> 404");
	expect(asked).toEqual(["InRelease", "Release", "Release.gpg"]);
});

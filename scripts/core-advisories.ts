// Some core packages publish advisories only in their own repository, where
// neither bun audit nor Dependabot sees them. This checks what we ship.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { dependencies as runtime } from "../deploy/docker/zero-runtime/package.json";
import { dependencies } from "../package.json";

// `only`: every advisory of the repository must name a package from this list.
const sources = [
	{ repository: "rocicorp/mono", only: ["@rocicorp/zero"] },
	{ repository: "elysiajs/elysia", only: ["elysia"] },
	{ repository: "oven-sh/bun", only: ["bun"] },
	{ repository: "better-auth/better-auth" },
];

// GHSA-hm3m-qmpp-vg84 is fixed locally until we move to Zero 1.14.
// deploy/docker/zero-runtime/patches/@rocicorp__zero@1.11.6.patch
// tests/container/zero-handoff.mjs runs against the built image in CI.
const backports = new Map([["GHSA-hm3m-qmpp-vg84", "@rocicorp/zero@1.11.6"]]);

const page = z.array(
	z.object({
		ghsa_id: z.string().min(1),
		state: z.literal("published"),
		vulnerabilities: z
			.array(
				z.object({
					package: z.object({ name: z.string().min(1) }),
					vulnerable_version_range: z.string().nullable(),
				}),
			)
			.min(1),
	}),
);

const zero = dependencies["@rocicorp/zero"];
if (runtime["@rocicorp/zero"] !== zero)
	throw new Error("Zero client and runtime pins differ");

function bunImageVersion(path: string): string {
	const versions = new Set(
		[...readFileSync(path, "utf8").matchAll(/oven\/bun:(\d+\.\d+\.\d+)-/g)].map(
			(match) => match[1],
		),
	);
	if (versions.size !== 1)
		throw new Error(`${path}: expected one Bun image version`);
	return [...versions][0];
}

// The version we ship, or null for a package we do not use.
function shippedVersion(name: string): string | null {
	if (name === "bun") {
		const versions = new Set(
			[
				"deploy/docker/Dockerfile",
				"deploy/docker/Dockerfile.all-in-one",
				"apps/push-relay/Dockerfile",
				".github/workflows/nightly.yml",
				".github/workflows/release.yml",
			].map(bunImageVersion),
		);
		if (versions.size !== 1) throw new Error("Bun image versions differ");
		return [...versions][0];
	}
	const manifest = `node_modules/${name}/package.json`;
	if (!existsSync(manifest)) return null;
	return JSON.parse(readFileSync(manifest, "utf8")).version;
}

// Reject syntax we don't understand: Bun.semver.satisfies returns false for
// invalid ranges.
function comparators(id: string, range: string | null): string {
	const parts = range?.trim().split(/\s*,\s*|(?<=\w)\s+(?=[<>=])/);
	if (
		!parts?.every((part) =>
			/^(?:[<>]=?|=)?\s*\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(part),
		)
	)
		throw new Error(`${id}: unsupported version range ${range}`);
	return parts.join(" ");
}

async function load(url: string): Promise<Response> {
	for (let attempt = 1; ; attempt++) {
		let failure: unknown;
		try {
			const response = await fetch(url, {
				redirect: "error",
				headers: process.env.GITHUB_TOKEN
					? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
					: {},
				signal: AbortSignal.timeout(30_000),
			});
			if (response.ok) return response;
			failure = new Error(`GitHub advisories HTTP ${response.status}`);
		} catch (error) {
			failure = error;
		}
		if (attempt === 3) throw failure;
		await Bun.sleep(attempt * 2_000);
	}
}

// GitHub's next link names the repository by number instead of by path.
const nextPage =
	/^https:\/\/api\.github\.com\/repositories\/\d+\/security-advisories\?/;

const affected = new Set<string>();
for (const { repository, only } of sources) {
	const seen = new Set<string>();
	let checked = 0;
	let next = `https://api.github.com/repos/${repository}/security-advisories?state=published&per_page=100`;
	while (next) {
		if (seen.has(next) || (seen.size > 0 && !nextPage.test(next)))
			throw new Error("Invalid GitHub advisory pagination");
		seen.add(next);
		const response = await load(next);
		for (const { ghsa_id: id, vulnerabilities } of page.parse(
			await response.json(),
		)) {
			for (const {
				package: entry,
				vulnerable_version_range,
			} of vulnerabilities) {
				if (only && !only.includes(entry.name))
					throw new Error(`${id}: unknown package ${entry.name}`);
				const version = shippedVersion(entry.name);
				if (!version) {
					if (only) throw new Error(`${entry.name} is not installed`);
					continue;
				}
				checked++;
				if (
					!Bun.semver.satisfies(
						version,
						comparators(id, vulnerable_version_range),
					)
				)
					continue;
				const shipped = `${entry.name}@${version}`;
				if (backports.get(id) === shipped) {
					console.log(`${id}: fixed by our patch for ${shipped}`);
					continue;
				}
				affected.add(`${id} (${shipped})`);
			}
		}
		next =
			response.headers.get("link")?.match(/<([^>]+)>; rel="next"/)?.[1] ?? "";
	}
	if (!checked) throw new Error(`${repository}: no advisory was checked`);
	console.log(`${repository}: ${checked} version ranges checked`);
}
if (affected.size) throw new Error(`Affected by:\n${[...affected].join("\n")}`);

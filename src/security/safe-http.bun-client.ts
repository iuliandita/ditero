// Fixture for safe-http.test.ts: vitest runs under Node, but production sends
// through Bun's own http client, which orders response events differently.
import { request } from "node:http";
import { safeFetch } from "./safe-http.ts";

const uncaught: string[] = [];
process.on("uncaughtException", (error) => uncaught.push(error.message));

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(incoming) {
		const path = new URL(incoming.url).pathname;
		if (path === "/slow") await Bun.sleep(1_000);
		return new Response("x".repeat(path === "/large" ? 300_000 : 5_000));
	},
});

// The policy check sees a public address; only the socket goes to loopback.
const deps = {
	resolver: {
		resolve4: async () => ["93.184.216.34"],
		resolve6: async () => [],
	},
	requestFn: ((url: URL, options: object, onResponse: never) =>
		request(
			new URL(url.pathname, server.url),
			{ ...options, lookup: undefined },
			onResponse,
		)) as never,
};

async function outcome(path: string, options: Parameters<typeof safeFetch>[1]) {
	try {
		const response = await safeFetch(
			`http://webhook.example${path}`,
			options,
			deps,
		);
		return `${response.status} ${(await response.text()).length}`;
	} catch (error) {
		return (error as Error).message;
	}
}

const results = {
	within: await outcome("/small", { maxResponseBytes: 5_000 }),
	oneChunk: await outcome("/small", { maxResponseBytes: 100 }),
	manyChunks: await outcome("/large", { maxResponseBytes: 100_000 }),
	headers: await outcome("/slow", { headersTimeoutMs: 100 }),
};
await Bun.sleep(100);
console.log(JSON.stringify({ ...results, uncaught }));
process.exit(0);

import { readFileSync } from "node:fs";
import { plugin } from "bun";

// Preloaded into the API server of a single test run. The release switch is a
// constant without a way in, so the test changes its source as it is loaded.
const CLOSED = "const PRIVATE_WORKSPACES_RELEASED = false;";

plugin({
	name: "open-private-workspaces",
	setup(build) {
		build.onLoad(
			{ filter: /\/src\/config\/private-workspaces\.ts$/ },
			(args) => {
				const source = readFileSync(args.path, "utf8");
				if (!source.includes(CLOSED))
					throw new Error("The private workspace release switch has moved");
				return {
					contents: source.replace(CLOSED, CLOSED.replace("false", "true")),
					loader: "ts",
				};
			},
		);
	},
});

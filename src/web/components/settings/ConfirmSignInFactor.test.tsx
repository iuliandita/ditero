import { expect, test, vi } from "vitest";
import { find, mount } from "../../lib/hook-renderer.test-util.ts";
import { ConfirmSignInFactor } from "./ConfirmSignInFactor.tsx";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	...(await import("../../lib/hook-renderer.test-util.ts")).hookMocks,
	useId: () => "id",
}));
vi.mock("../../lib/auth-client.ts", () => ({
	authClient: { $fetch: confirm },
}));
vi.mock("./SignOutOtherSessions.tsx", () => ({ SignOutOtherSessions: "div" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("@/components/ui/dialog", () => ({
	Dialog: "dialog",
	DialogContent: "div",
	DialogDescription: "p",
	DialogFooter: "footer",
	DialogHeader: "header",
	DialogTitle: "h2",
}));

test.each([
	["continues while the prompt is open", true, 1],
	["does nothing after the prompt was removed", false, 0],
] as const)("an accepted password %s", async (_, stays, calls) => {
	vi.stubGlobal("document", { activeElement: null, cookie: "" });
	const answer = Promise.withResolvers<object>();
	confirm.mockReset().mockReturnValue(answer.promise);
	const onConfirmed = vi.fn();
	let shown = true;
	const Shell = () =>
		shown ? (
			<ConfirmSignInFactor
				action="delete-account"
				onClose={() => {}}
				onConfirmed={onConfirmed}
			/>
		) : null;
	const view = mount(<Shell />);
	const form = find(view.render(), ({ type }) => type === "form");
	const submit = form?.props.onSubmit as (event: object) => void;
	submit({ preventDefault: () => {} });
	await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
	shown = stays;
	view.render();
	answer.resolve({ data: { status: true }, error: null });
	for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done));
	expect(onConfirmed).toHaveBeenCalledTimes(calls);
	vi.unstubAllGlobals();
});

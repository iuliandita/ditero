import type { ReactElement, ReactNode } from "react";

// Runs function components with working state and effects, for tests that need
// interaction without a DOM. Use inside vi.mock("react").
type Slot = { value?: unknown; deps?: unknown[]; cleanup?: unknown };
type Host = {
	type: string;
	props: Record<string, unknown>;
	children: Output[];
};
type Output = Host | string;

let instances = new Map<string, Slot[]>();
let slots: Slot[] = [];
let cursor = 0;
let effects: Array<() => void> = [];

function slot(): Slot {
	slots[cursor] ??= {};
	return slots[cursor++];
}
const changed = (a: unknown[] | undefined, b: unknown[] | undefined) =>
	!a || !b || b.some((value, i) => !Object.is(value, a[i]));

export const hookMocks = {
	useState(initial: unknown) {
		const own = slot();
		if (!("value" in own))
			own.value = typeof initial === "function" ? initial() : initial;
		return [
			own.value,
			(next: unknown) => {
				own.value = typeof next === "function" ? next(own.value) : next;
			},
		];
	},
	useRef(initial: unknown) {
		const own = slot();
		own.value ??= { current: initial };
		return own.value;
	},
	useCallback(callback: unknown, deps?: unknown[]) {
		const own = slot();
		if (changed(own.deps, deps)) {
			own.deps = deps;
			own.value = callback;
		}
		return own.value;
	},
	useMemo(create: () => unknown, deps?: unknown[]) {
		const own = slot();
		if (changed(own.deps, deps)) {
			own.deps = deps;
			own.value = create();
		}
		return own.value;
	},
	// `until` renders again by itself, so a change needs no notice.
	useSyncExternalStore(
		subscribe: (listener: () => void) => () => void,
		getSnapshot: () => unknown,
	) {
		hookMocks.useEffect(() => subscribe(() => {}), [subscribe]);
		return getSnapshot();
	},
	useEffect(effect: () => unknown, deps?: unknown[]) {
		const own = slot();
		if (!changed(own.deps, deps)) return;
		own.deps = deps;
		effects.push(() => {
			if (typeof own.cleanup === "function") own.cleanup();
			own.cleanup = effect();
		});
	},
};

function resolve(node: ReactNode, path: string, seen: Set<string>): Output[] {
	if (node === null || node === undefined || typeof node === "boolean")
		return [];
	if (Array.isArray(node))
		return node.flatMap((child, i) =>
			resolve(child, `${path}/${child?.key ?? i}`, seen),
		);
	if (typeof node !== "object") return [String(node)];
	const { type, props } = node as ReactElement<Record<string, unknown>>;
	if (typeof type === "function") {
		const id = `${path}:${type.name}`;
		seen.add(id);
		if (!instances.has(id)) instances.set(id, []);
		slots = instances.get(id) as Slot[];
		cursor = 0;
		return resolve(
			(type as (props: unknown) => ReactNode)(props),
			`${id}>`,
			seen,
		);
	}
	const children = resolve(props.children as ReactNode, `${path}>`, seen);
	return typeof type === "string" ? [{ type, props, children }] : children;
}

function render(root: ReactElement): Output[] {
	const seen = new Set<string>();
	const output = resolve(root, "", seen);
	for (const [id, own] of instances)
		if (!seen.has(id)) {
			for (const { cleanup } of own)
				if (typeof cleanup === "function") cleanup();
			instances.delete(id);
		}
	for (const effect of effects.splice(0)) effect();
	return output;
}

export const text = (output: Output[]): string =>
	output
		.map((node) => (typeof node === "string" ? node : text(node.children)))
		.join("");

const HIDDEN =
	/(?:^|\s)(?:hidden|invisible|collapse|sr-only|opacity-0|text-transparent|size-0|h-0|w-0)(?:\s|$)/;

// Text a sighted person can read: drops whatever the markup hides.
export const visibleText = (output: Output[]): string =>
	output
		.map((node) => {
			if (typeof node === "string") return node;
			const { hidden, className, style } = node.props as {
				hidden?: boolean;
				className?: string;
				style?: Record<string, unknown>;
			};
			return hidden ||
				HIDDEN.test(className ?? "") ||
				style?.display === "none" ||
				style?.visibility === "hidden" ||
				style?.opacity === 0
				? ""
				: visibleText(node.children);
		})
		.join("");

export function find(
	output: Output[],
	match: (node: Host) => boolean,
): Host | undefined {
	for (const node of output) {
		if (typeof node === "string") continue;
		const found = match(node) ? node : find(node.children, match);
		if (found) return found;
	}
}

export const byTestId = (id: string) => (node: Host) =>
	node.props["data-testid"] === id;

export function mount(root: ReactElement) {
	instances = new Map();
	effects = [];
	return {
		render: () => render(root),
		// setImmediate must stay real: hashing settles off the microtask queue.
		async until(ready: (output: Output[]) => boolean): Promise<Output[]> {
			for (let i = 0; i < 2000; i++) {
				const output = render(root);
				if (ready(output)) return output;
				await new Promise((done) => setImmediate(done));
			}
			throw new Error(`never settled: ${text(render(root))}`);
		},
	};
}

export function NativeSignInCode({ code }: { code: string }) {
	return (
		<span dir="ltr" data-testid="native-sign-in-code">
			<span
				aria-hidden="true"
				className="font-mono text-2xl font-semibold tracking-widest"
			>
				{code.slice(0, 3)} {code.slice(3)}
			</span>
			<span className="sr-only">{[...code].join(", ")}</span>
		</span>
	);
}

import { useEffect, useRef } from "react";
import { connectionRetry } from "./connection-required.ts";

// Keep the retry timer across refetches: Better Auth clears the error as soon
// as a request starts, while still publishing the previous signed-in session.
export function useSessionRetry(
	checking: boolean,
	hasError: boolean,
	refetch: () => Promise<unknown>,
) {
	const failed = useRef(hasError);
	failed.current = hasError;
	useEffect(() => {
		if (!checking) return;
		const retry = connectionRetry(async () => {
			if (failed.current) await refetch();
		}, window);
		return retry.stop;
	}, [checking, refetch]);
}

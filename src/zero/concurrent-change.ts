// A concurrent change overtook this transaction before it held its locks. It
// carries PostgreSQL's serialization failure code, so the server reruns the
// mutation instead of recording it as refused, which would drop the edit.
export class ConcurrentChangeError extends Error {
	readonly code = "40001";
	override readonly name = "ConcurrentChangeError";
}

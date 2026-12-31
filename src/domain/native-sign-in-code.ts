// Crockford base32: no I, L, O or U, so no character is mistaken for another.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 6;

// A comparison aid, not a credential. The challenge is left out because the
// requester chooses it and could search offline for a wanted code. The origin
// stops a server from relaying another server's grant id unchanged; it cannot
// stop one that searches for a matching id, so people compare the address too.
export async function nativeSignInCode(
	origin: string,
	grantId: string,
): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				`ditero-native-sign-in-code:v1:${origin}:${grantId}`,
			),
		),
	);
	// 256 is a multiple of 32, so the remainder is unbiased.
	return Array.from(digest.subarray(0, LENGTH), (b) => ALPHABET[b % 32]).join(
		"",
	);
}

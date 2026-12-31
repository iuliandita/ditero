// Crockford base32: no I, L, O or U, so no character is mistaken for another.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 6;

// A comparison aid, not a credential. It hashes the grant id, which the server
// picks at random; the challenge is the requester's choice and could be ground
// offline to hit a chosen code.
export async function nativeSignInCode(grantId: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`ditero-native-sign-in-code:v1:${grantId}`),
		),
	);
	// 256 is a multiple of 32, so the remainder is unbiased.
	return Array.from(digest.subarray(0, LENGTH), (b) => ALPHABET[b % 32]).join(
		"",
	);
}

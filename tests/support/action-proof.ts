import type { RequireActionProof } from "../../src/auth/factor-confirmation.ts";

// For suites about what an action does, not about who may start it.
export const acceptProof: RequireActionProof = async () => async () => {};

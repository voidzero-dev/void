/** Hard ceiling on a build credential's lifetime — even an "unlimited" (0) build
 * timeout can't mint an unbounded-life credential. */
export const DEPLOY_TOKEN_HARD_MAX_MINUTES = 60;
/** Margin so the credential outlives the build's own timeout. */
const DEPLOY_TOKEN_MARGIN_SECONDS = 5 * 60;

/** TTL (seconds) for a build credential that must cover a full build whose
 * wall-clock limit is `timeoutMinutes` (0 = unlimited → capped at the hard max),
 * plus margin. */
export function deployTokenTtlSecondsForBuildMinutes(timeoutMinutes: number): number {
  const buildMinutes = timeoutMinutes > 0 ? timeoutMinutes : Infinity;
  const cappedMinutes = Math.min(buildMinutes, DEPLOY_TOKEN_HARD_MAX_MINUTES);
  return cappedMinutes * 60 + DEPLOY_TOKEN_MARGIN_SECONDS;
}

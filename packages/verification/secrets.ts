/**
 * The judge's own credentials, and the environment every program vgate starts gets without them. No dependencies:
 * the CLI (cli/runtime.ts re-exports these), the framework (declared environments) and the packages (guardrails,
 * formal checks, benchmarks, agent runners) all import it.
 *
 * Every program vgate starts may run a pull request's code (its tests, stack script, app, migrations, linters with the
 * PR's own config, formal specs, benchmark commands, agents), and that code must never read these: with a signing key
 * or a runner key it could sign its own evidence as the judge, with an enrolment token it could enrol a runner of its
 * own, and with the autonomy switch it could lift the factory's limits.
 */

/**
 * - `VGATE_SIGNING_*`: evidence-signing keys (HMAC secret, Ed25519 private and public key).
 * - `VGATE_RUNNER_KEY*`: a runner's push key and its id (`vgate push`).
 * - `VGATE_ENROLL_TOKEN`: a one-time runner enrolment token (`vgate runner enroll`).
 * - `VGATE_OIDC_*`: CI identity claims copied from the CI's environment into a signature (signing.ts ciOidcClaims).
 *   They are plain environment values, not a verified OIDC token; they are kept from PR code so it cannot rewrite
 *   them, not because they are secret.
 * - `VGATE_READ_TOKEN`: a project's read-only token (`vgate promote --check`, docs/stages.md "Read tokens").
 * - `VGATE_ID_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`: the CI job's OIDC ID token (GitLab) and the bearer that mints
 *   one (GitHub Actions). With either, code could exchange it for a CI credential that pushes evidence, creates releases
 *   and promotes as the job's identity (`vgate push --oidc`, docs/stages.md "CI identities").
 * - `VGATE_FACTORY_TOKEN`, `VGATE_WEBHOOK_SECRET*`: the control plane's credentials.
 * - `VGATE_ALLOW_AUTONOMY`: the out-of-band autonomy switch.
 */
export const JUDGE_SECRET =
  /^(VGATE_SIGNING_|VGATE_RUNNER_KEY|VGATE_ENROLL_TOKEN$|VGATE_OIDC_|VGATE_READ_TOKEN$|VGATE_ID_TOKEN$|ACTIONS_ID_TOKEN_REQUEST_TOKEN$|VGATE_FACTORY_TOKEN$|VGATE_WEBHOOK_SECRET|VGATE_ALLOW_AUTONOMY$)/i;

/** `base` without JUDGE_SECRET variables. */
export function withoutJudgeSecrets(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !JUDGE_SECRET.test(key)));
}

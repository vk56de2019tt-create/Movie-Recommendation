# Repository engineering instructions

## Start by inspecting

- Trace the relevant source path before making changes.
- Use `package.json`, `tsconfig.json`, `vite.config.ts`, `wrangler.jsonc`, and the files under `src/` and `tests/`.
- Preserve existing user changes and Git history. Do not initialize another repository.
- Never read or commit `.env`, `.dev.vars`, credentials, or secret values. `.env.example` is the only environment example file that may be inspected.

## Implementation

- Make small, targeted source changes that solve the requested behavior.
- Prefer existing helpers and patterns. Avoid unrelated refactoring and cosmetic changes.
- Keep React 19, TypeScript, Vite, Hono, Cloudflare Workers, and D1 behavior consistent.
- For discovery or provider changes, distinguish live requests, mocks, deterministic fallbacks, and cached results.
- Do not claim success from static inspection alone.

## Verification

- Use `npm test` for tests, `npm run lint` for TypeScript checks, and `npm run build` for production builds.
- For UI changes, verify the relevant route or interaction in addition to the automated checks when possible.
- Run the smallest relevant validation first, then the complete baseline when warranted.
- Inspect `git diff --stat` and `git diff` before declaring completion.

## Collaboration

- Delegate only independent, narrowly scoped work.
- The architect and research specialist are read-only.
- The code reviewer is read-only and must review actual diffs.
- QA must run evidence-producing checks and report failures accurately.
- The lead engineer integrates findings, makes implementation changes, and owns final delivery.
- Call out uncertainty or disagreement explicitly rather than silently choosing an assumption.

## Delivery principles

1. Inspect source and the relevant execution path before changing it.
2. Implement requested behavior; do not stop at analysis or plans.
3. Preserve existing work and project history.
4. Make small, targeted changes and prefer existing patterns.
5. Never report tests, builds, provider requests, or deployments as successful unless executed.
6. Distinguish live results, mocks, deterministic fallbacks, and cached results.
7. Never read, print, stage, or commit `.env`, `.dev.vars`, credentials, or secret values.
8. Require explicit approval before force-pushing, hard-resetting, deleting substantial directories, deploying, or publishing.
9. Inspect final status and diff before delivery.

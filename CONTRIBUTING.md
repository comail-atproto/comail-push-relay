# Contributing to comail-push-relay

See [README.md](README.md) for local setup.

## Pull requests

Branch from `main`, keep changes focused, and sign every commit so GitHub marks it Verified. Link the owning issue or include `No-Issue: <reason>` for small changes. Merging requires passing checks and an approving review.

Include `What & why`, `Test evidence`, and `Deployment impact` from the PR template and omit unused headings. For backend, persistent-state, schema, credential, or API changes, state rollback steps, recovery checks, and anything a code revert cannot undo. Use GitHub stacks (`gh stack`) for dependent PRs in this repository and note cross-repository dependencies in the body.

Keep changes safe to deploy in any order. Ship new behavior beside the old, switch over after both sides release, and remove the old path later; explain if deploy order cannot be avoided. For visual changes, attach synthetic before/after media directly to the PR (keep the PR in draft if unavailable) and never commit review captures. Product assets belong in Git.

## Code and local checks

Write a failing test before changing behavior, update generated or vendored code through its source or dependency pin, and remove unused code or debug leftovers before review. Keep comments brief and focused on non-obvious contracts or constraints; omit tool notes and tracker IDs. Preserve licenses, diagnostics, and security boundaries.

```sh
npm ci --ignore-scripts
npm test
```

See [docs/testing.md](docs/testing.md) for targeted suites and [docs/dependency-updates.md](docs/dependency-updates.md) for Dependabot policy.

## Issues, security, and AI

Search existing issues before opening one with the issue template. Report vulnerabilities privately via [SECURITY.md](SECURITY.md). [AI-assisted contributions are allowed](AI_POLICY.md) without disclosure or model credits; contributors own correctness, licensing, and the right to submit their work.

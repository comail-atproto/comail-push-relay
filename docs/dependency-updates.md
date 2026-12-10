# Dependency updates

## Qualifying updates

Dependabot groups weekly patch and stable minor updates per ecosystem (at most one open routine PR per ecosystem; security updates use a separate uncapped queue). Single-commit verified Dependabot PRs for application patches and `>=1.0` minors qualify for automated approval and merge. Multi-commit PRs, majors, GitHub Actions, Nix, native dependencies, pre-1.0 minors, and updates missing package version metadata require human review.

## Approval and merge flow

The `pull_request_target` workflow runs from `main` without checking out PR code. After verifying bot identity and commit signature, the metadata job records an approval for that exact SHA. Once required checks pass, `scripts/dependency-merge.py` runs in the `dependency-automation` environment with a repository-scoped App token (so `main` CI/CD triggers), rechecks the head SHA, signature, approval, base branch, draft state, and `human` hold label, and squash-merges using the reviewed PR title while preserving signed commit trailers. Any new commit requires fresh approval.

## Controls and bundled policy

Before enabling `COMAIL_DEPENDENCY_AUTOMERGE_ENABLED`:

- Require verified signatures, the full application test suite, and `dependency-security` in GitHub. Keep the existing secret, customer-data, Go binary, and deployment health checks in place.
- Give Dependabot its own read-only source and cache secrets. Keep deployment credentials separate.
- Verify that a Dependabot PR merged by the App passes the required checks and starts CI/CD on `main`.

Unset the variable and cancel active runs to pause automation.

Because this repository is public, it runs on GitHub-hosted runners and pins `scripts/comail-policy-0.1.0.pyz` from `atmosphere-mail` rather than calling private shared CI actions. `scripts/test_dependency_merge.py` verifies stale-approval rejection and PR-title squash payloads against the pinned bundle.

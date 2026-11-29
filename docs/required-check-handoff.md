# Push relay required-check handoff

[Test and publish push relay](../.github/workflows/release.yml) provides both
branch checks. `Build and test push relay` installs the locked Node dependencies,
checks the dependency-merge rules with
`python3 -B -m unittest scripts.test_dependency_merge`, runs `npm test`,
audits dependencies with `npm audit --audit-level=high`, and scans committed
source with the pinned TruffleHog action.

The `ci` job succeeds only when the build job succeeds. A build failure,
cancellation, skip or missing result keeps the check from passing. The job has
no repository permissions and does not repeat the test suite.

The workflow packages the tested artifact on push. After a successful push
build on `main`, the publish job creates a prerelease when the version script
returns a new version.

The workflow replaced `Validate push relay`. Keep human approval, signed
commits, strict branch freshness, and the `Build and test push relay` check
required.

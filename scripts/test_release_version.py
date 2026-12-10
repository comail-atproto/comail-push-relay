import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name('release-version.py')
SPEC = importlib.util.spec_from_file_location('release_version', SCRIPT)
release_version = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release_version)


def git(cwd, *args):
    subprocess.run(
        ['git', '-c', 'user.name=Release Test', '-c', 'user.email=release@example.test',
         '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
         '-c', 'core.hooksPath=/dev/null', *args],
        cwd=cwd, check=True, capture_output=True,
    )


def run_cli(cwd, *args):
    return subprocess.run(
        [sys.executable, '-B', str(SCRIPT.resolve()), *args],
        cwd=cwd, text=True, capture_output=True,
    )


class ReleaseVersionTests(unittest.TestCase):
    def test_cli_reads_older_fix_and_skips_docs_only_history(self):
        with tempfile.TemporaryDirectory() as repo:
            git(repo, 'init', '-q')
            git(repo, 'commit', '--allow-empty', '-m', 'chore: start history')
            git(repo, 'tag', 'v0.1.0')
            git(repo, 'commit', '--allow-empty', '-m', 'docs: clarify setup')
            self.assertEqual(run_cli(repo).stdout, '')
            git(repo, 'commit', '--allow-empty', '-m', 'fix: handle timeout')
            git(repo, 'commit', '--allow-empty', '-m', 'docs: describe retries')
            self.assertEqual(run_cli(repo).stdout, 'v0.1.1\n')

    def test_manual_patch_uses_latest_merged_tag(self):
        with tempfile.TemporaryDirectory() as repo:
            git(repo, 'init', '-q')
            git(repo, 'commit', '--allow-empty', '-m', 'chore: start history')
            git(repo, 'tag', 'v0.1.9')
            git(repo, 'tag', 'v0.1.10')
            empty = run_cli(repo, '--maintenance-patch')
            self.assertNotEqual(empty.returncode, 0)
            self.assertIn('No commits since the latest release', empty.stderr)
            git(repo, 'commit', '--allow-empty', '-m', 'chore: update CI')
            self.assertEqual(run_cli(repo, '--maintenance-patch').stdout, 'v0.1.11\n')
            git(repo, 'commit', '--allow-empty', '-m', 'feat: add a feature')
            larger = run_cli(repo, '--maintenance-patch')
            self.assertNotEqual(larger.returncode, 0)
            self.assertIn('Pending changes require a larger release', larger.stderr)

    def test_no_matching_change_does_not_release(self):
        self.assertIsNone(release_version.next_version('v0.1.0', ['docs: clarify setup']))

    def test_fix_and_perf_make_patch_release(self):
        self.assertEqual(release_version.next_version('v0.1.0', ['perf: reduce startup work']), 'v0.1.1')

    def test_feature_makes_minor_release_even_with_fixes(self):
        self.assertEqual(release_version.next_version('v0.1.0', ['fix: handle timeout', 'feat: add metrics']), 'v0.2.0')

    def test_breaking_change_bumps_minor_before_one(self):
        self.assertEqual(release_version.next_version('v0.1.0', ['feat!: replace endpoint']), 'v0.2.0')

    def test_breaking_change_bumps_major_after_zero(self):
        self.assertEqual(release_version.next_version('v1.4.2', ['feat: new endpoint\n\nBREAKING CHANGE: remove old endpoint']), 'v2.0.0')


if __name__ == '__main__':
    unittest.main()

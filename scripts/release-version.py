"""Choose the next release version from Conventional Commit messages."""
import argparse
import re
import subprocess


TAG = re.compile(r'^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')
COMMIT = re.compile(r'^[a-z]+(?:\([^)]+\))?(?P<breaking>!)?: .+')


def parse_tag(tag):
    match = TAG.fullmatch(tag)
    if not match:
        raise ValueError(f'Invalid release tag: {tag}')
    return tuple(map(int, match.groups()))


def next_version(current_tag, messages):
    major, minor, patch = parse_tag(current_tag)
    bump = 0
    for message in messages:
        header = message.splitlines()[0] if message.splitlines() else ''
        commit = COMMIT.fullmatch(header)
        if (commit and commit.group('breaking')) or re.search(r'^BREAKING CHANGE:', message, re.M):
            bump = 3
        elif commit:
            kind = header.split(':', 1)[0].split('(', 1)[0]
            bump = max(bump, {'feat': 2, 'fix': 1, 'perf': 1}.get(kind, 0))
    if bump == 3 and major > 0:
        return f'v{major + 1}.0.0'
    if bump >= 2:
        return f'v{major}.{minor + 1}.0'
    return f'v{major}.{minor}.{patch + 1}' if bump == 1 else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--maintenance-patch', action='store_true')
    args = parser.parse_args()
    tags = subprocess.check_output(['git', 'tag', '--merged', 'HEAD', '--list', 'v[0-9]*'], text=True).splitlines()
    versions = [(parse_tag(tag), tag) for tag in tags if TAG.fullmatch(tag)]
    if not versions:
        raise SystemExit('No vX.Y.Z release tag found')
    (major, minor, patch), latest_tag = max(versions)
    log = subprocess.check_output(['git', 'log', '-z', '--format=%s%n%b', f'{latest_tag}..HEAD'], text=True)
    version = next_version(latest_tag, [m for m in log.split('\0') if m.strip()])
    if args.maintenance_patch:
        if not log:
            raise SystemExit('No commits since the latest release')
        patch_version = f'v{major}.{minor}.{patch + 1}'
        if version and version != patch_version:
            raise SystemExit('Pending changes require a larger release')
        version = patch_version
    if version:
        print(version)


if __name__ == '__main__':
    main()

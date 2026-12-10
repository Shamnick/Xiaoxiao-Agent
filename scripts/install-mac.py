"""Install or roll back a verified Xiaoxiao application bundle on macOS."""
import argparse
import ctypes
import json
import fcntl
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile

BUNDLE = 'Xiaoxiao Agent.app'


def swap(left, right):
    libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
    if libc.renamex_np(os.fsencode(left), os.fsencode(right), 2) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def verify(bundle, team):
    if bundle.is_symlink() or not bundle.is_dir():
        raise ValueError('应用包路径无效')
    with (bundle / 'Contents/Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    if info.get('CFBundleIdentifier') != 'com.xiaoxiao.agent':
        raise ValueError('应用标识不匹配')
    requirement = 'identifier "com.xiaoxiao.agent"'
    if team:
        if not re.fullmatch('[A-Z0-9]{10}', team):
            raise ValueError('开发团队 ID 无效')
        requirement += (' and anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
                        ' and certificate leaf[subject.OU] = "' + team + '"')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '-R=' + requirement, bundle], check=True)
    if team:
        subprocess.run(['/usr/sbin/spctl', '--assess', '--type', 'execute', bundle], check=True)
    return info['CFBundleShortVersionString']


def install(source, directory, team, checkpoint=lambda phase: None):
    target = directory / BUNDLE
    lock = os.open(directory / '.xiaoxiao-install.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        version = verify(source, team)
        previous = verify(target, None) if os.path.lexists(target) else None
        if source.resolve() == target.resolve():
            raise ValueError('请选择要安装的另一份应用包')
        staging = Path(tempfile.mkdtemp(prefix='.xiaoxiao-version-', dir=directory))
        candidate = staging / BUNDLE
        try:
            subprocess.run(['/usr/bin/ditto', source, candidate], check=True)
            if verify(candidate, team) != version:
                raise ValueError('复制期间版本发生变化')
            checkpoint('staged')
        except BaseException:
            shutil.rmtree(staging)
            raise
        if previous is None:
            os.rename(candidate, target)
            staging.rmdir()
        else:
            swap(candidate, target)
        checkpoint('installed')
        return version, candidate if previous is not None else None
    finally:
        os.close(lock)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('--directory', type=Path, default=Path('/Applications'), help='existing destination directory')
    parser.add_argument('--json', action='store_true', help='print the installed version and preserved bundle as JSON')
    auth = parser.add_mutually_exclusive_group(required=True)
    auth.add_argument('--local', action='store_true', help='install a locally built ad-hoc signed bundle')
    auth.add_argument('--team', help='expected Developer ID team of a distributed build')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('需要 macOS')
    version, backup = install(args.bundle, args.directory.resolve(), args.team)
    if args.json:
        print(json.dumps({'version': version, 'backup': str(backup) if backup else None}))
        sys.exit(0)
    print('已安装', version)
    if backup:
        print('之前的应用版本', backup)

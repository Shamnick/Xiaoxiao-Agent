"""Exercise both sides of the APFS bundle swap with SIGKILL in an isolated directory."""
import argparse
import importlib.util
import multiprocessing
import os
from pathlib import Path
import signal
import sys
import tempfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('installer', Path(__file__).with_name('install-mac.py'))
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


def interrupted(source, directory, when, team):
    def kill(phase):
        if phase == when:
            os.kill(os.getpid(), signal.SIGKILL)
    installer.install(source, directory, team, checkpoint=kill)


def main(old, new, team=None):
    old_version = installer.verify(old, team)
    new_version = installer.verify(new, team)
    assert old_version != new_version
    with tempfile.TemporaryDirectory(prefix='xiaoxiao-swap-') as tmp:
        directory = Path(tmp)
        target = directory / installer.BUNDLE
        installer.install(old, directory, team)
        for phase, expected in [('staged', old_version), ('installed', new_version)]:
            p = multiprocessing.get_context('spawn').Process(target=interrupted, args=(new, directory, phase, team))
            p.start()
            p.join(90)
            assert p.exitcode == -signal.SIGKILL
            assert installer.verify(target, team) == expected
        preserved = next(p for p in directory.glob('.xiaoxiao-version-*/*.app') if installer.verify(p, team) == old_version)
        installer.install(preserved, directory, team)
        assert installer.verify(target, team) == old_version
        print('PASS: killed before and after swap, verified old and new signed bundles and restored the preserved version.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('old', type=Path)
    parser.add_argument('new', type=Path)
    parser.add_argument('--team')
    args = parser.parse_args()
    main(args.old, args.new, args.team)

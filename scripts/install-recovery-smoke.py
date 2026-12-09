"""Exercise both sides of the APFS bundle swap with SIGKILL in an isolated directory."""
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


def interrupted(source, directory, when):
    def kill(phase):
        if phase == when:
            os.kill(os.getpid(), signal.SIGKILL)
    installer.install(source, directory, None, checkpoint=kill)


def main(old, new):
    old_version = installer.verify(old, None)
    new_version = installer.verify(new, None)
    assert old_version != new_version
    with tempfile.TemporaryDirectory(prefix='xiaoxiao-swap-') as tmp:
        directory = Path(tmp)
        target = directory / installer.BUNDLE
        installer.install(old, directory, None)
        for phase, expected in [('staged', old_version), ('installed', new_version)]:
            p = multiprocessing.get_context('spawn').Process(target=interrupted, args=(new, directory, phase))
            p.start()
            p.join(90)
            assert p.exitcode == -signal.SIGKILL
            assert installer.verify(target, None) == expected
        preserved = next(p for p in directory.glob('.xiaoxiao-version-*/*.app') if installer.verify(p, None) == old_version)
        installer.install(preserved, directory, None)
        assert installer.verify(target, None) == old_version
        print('PASS: killed before and after swap, verified old and new signed bundles and restored the preserved version.')


if __name__ == '__main__':
    main(*map(Path, sys.argv[1:]))

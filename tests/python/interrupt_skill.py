"""Stop a real CLI child between specific durable steps, without running cleanup."""
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'skills/quark-drive/scripts'))
import quark_drive as cli
from quark_transfer import Job

point = sys.argv.pop(1)
original_save = Job.save
original_atomic = cli.atomic
original_init = Job.__init__


def stop(here):
    if point == 'interrupt-' + here:
        raise KeyboardInterrupt
    if point == here:
        os._exit(91)


def save(self, phase, **changes):
    if phase == 'downloading' and self.s['extents'] or phase == 'downloaded':
        stop('last-byte')
    stop('before-' + phase)
    original_save(self, phase, **changes)
    if phase == 'downloading' and self.s['extents']:
        stop('first-extent')
    stop('after-' + phase)


def atomic(path, value):
    if value.get('create') and value.get('jobId'):
        if 'expectedSize' in value:
            stop('before-replacement-map')
        stop('before-map')
    original_atomic(path, value)
    if value.get('jobId'):
        stop('after-map' if value.get('create') else 'after-alias')


def init(self, *args, **kwargs):
    original_init(self, *args, **kwargs)
    stop('printed')


Job.save = save
Job.__init__ = init
cli.atomic = atomic
sys.exit(cli.main())

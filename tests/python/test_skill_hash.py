import hashlib
import io
from pathlib import Path
import random
import struct
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'skills/quark-drive/scripts'))
import quark_hash as q


class HashTests(unittest.TestCase):
    def test_vectors(self):
        vectors = [
            (b'', 'd41d8cd98f00b204e9800998ecf8427e', 'da39a3ee5e6b4b0d3255bfef95601890afd80709',
             'dcfcd07e645d245babe887e5e2daa016', '', '', []),
            (b'abc', '900150983cd24fb0d6963f7d28e17f72', 'a9993e364706816aba3e25717850c26c9cd0d89d',
             '38026ed22fc1a91d92b5d2ef93540f20', 'YmM=', 'YWJj', ['kAFQmDzST7DWlj99KOF/cg==']),
            (bytes(range(131)), 'cc188799001d39bf0854be3426d93d51',
             '76382259107c56b3f798107a8acc62b32d8ec2c6', '01fcf9478c94d87104885baefe5253e1',
             'NDU2Nzg5Ojs=', 'OTo7PD0+P0A=', ['stP1a8GX/ZhdWWUHm15xSA==',
                                             'mgzgU1m1AsIHxOj/g2ELQA==', 's4V2CpiLSU0/nfQ0VpKBdg=='])]
        for data, md5, sha1, seed, c1, c2, parts in vectors:
            f = io.BytesIO(data)
            seed1 = '70b434cc6e5939c4613606e7b7baed8d'
            self.assertEqual(q.samples(f, len(data), seed1),
                             dict(seed1=seed1, seed2=seed, code1=c1, code2=c2))
            digests, h, actual = q.hashes(f, len(data), 64)
            self.assertEqual(digests, dict(md5=md5, sha1=sha1))
            self.assertEqual(parts, [v for _, v in actual])
            if len(data) < 64:
                self.assertEqual(h, q.INITIAL)
        self.assertEqual(actual[1][0]['h'], [3115087227,3156834597,774009460,109522836,3421132449])
        self.assertEqual(actual[2][0]['h'], [3760958654,317847783,42356188,3898829684,2856717792])
        self.assertEqual(h, actual[2][0]['h'])

    def test_unaligned(self):
        rand = random.Random(23)
        for _ in range(30):
            data = rand.randbytes(rand.randrange(200, 5000))
            step = rand.randrange(33, 500) | 1
            digests, h, parts = q.hashes(io.BytesIO(data), len(data), step)
            self.assertEqual(digests['sha1'], hashlib.sha1(data).hexdigest())
            self.assertEqual(digests['md5'], hashlib.md5(data).hexdigest())
            for part, _ in parts:
                off = part.get('offset', 0)
                # Independently check each boundary by padding that prefix and
                # comparing the continuation with hashlib's final digest.
                ref = q.Portable()
                ref.h = part.get('h', q.INITIAL)
                ref.update(data[off // 64 * 64:off] + b'\x80' +
                           bytes((55 - off) % 64) + struct.pack('>Q', off * 8))
                self.assertEqual(struct.pack('>5I', *ref.h), hashlib.sha1(data[:off]).digest())
            ref = q.Portable()
            ref.update(data)
            self.assertEqual(h, ref.h)

    def test_speed(self):
        size = 64 * q.CHUNK if q.Chain == q.OpenSSL else 65536
        data = io.BytesIO(bytes(size))
        start = time.perf_counter()
        q.hashes(data, size, 4194305)
        print(f'{q.Chain.__name__} {size / q.CHUNK / (time.perf_counter()-start):.1f} MiB/s',
              file=sys.stderr)

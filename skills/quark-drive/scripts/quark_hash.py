"""SHA-1 checkpoints for Quark. Only complete, unpadded blocks contribute to h."""
import base64
import ctypes
import ctypes.util
import hashlib
import os
import struct
import sys
from pathlib import Path

INITIAL = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
MASK = 0xffffffff
CHUNK = 1024 * 1024


def rol(value, bits):
    return ((value << bits) | (value >> (32 - bits))) & MASK


class Portable:
    def __init__(self):
        self.h = INITIAL.copy()
        self.tail = b''

    def update(self, data):
        data = self.tail + data
        end = len(data) // 64 * 64
        self.tail = data[end:]
        for pos in range(0, end, 64):
            w = list(struct.unpack_from('>16I', data, pos))
            for i in range(16, 80):
                w.append(rol(w[i-3] ^ w[i-8] ^ w[i-14] ^ w[i-16], 1))
            a, b, c, d, e = self.h
            for i, word in enumerate(w):
                if i < 20:
                    f = ((b & c) | (~b & d)) + 0x5a827999
                elif i < 40:
                    f = (b ^ c ^ d) + 0x6ed9eba1
                elif i < 60:
                    f = ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc
                else:
                    f = (b ^ c ^ d) + 0xca62c1d6
                a, b, c, d, e = (rol(a, 5) + f + e + word) & MASK, a, rol(b, 30), c, d
            self.h = [(x + y) & MASK for x, y in zip(self.h, [a, b, c, d, e])]


class OpenSSL:
    # SHA_CTX starts with five SHA_LONG (uint32) words in libcrypto.
    def __init__(self):
        self.ctx = (ctypes.c_uint32 * 64)()
        if LIB.SHA1_Init(self.ctx) != 1:
            raise ValueError()

    @property
    def h(self):
        return self.ctx[:5]

    def update(self, data):
        if LIB.SHA1_Update(self.ctx, data, len(data)) != 1:
            raise ValueError()


def load():
    if os.name == 'nt':
        # Load only the library bundled with this interpreter, never from cwd.
        paths = (Path(sys.base_prefix) / 'DLLs').glob('libcrypto-*.dll')
    else:
        paths = [ctypes.util.find_library('crypto')]
    for path in paths:
        if path:
            try:
                lib = ctypes.CDLL(str(path))
                lib.SHA1_Init.argtypes = [ctypes.c_void_p]
                lib.SHA1_Update.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t]
                return lib
            except (OSError, AttributeError):
                pass


LIB = load()
Chain = Portable
if LIB:
    try:
        probe = OpenSSL()
        probe.update(bytes(range(65)))
        if probe.h == [3115087227, 3156834597, 774009460, 109522836, 3421132449]:
            Chain = OpenSSL
    except ValueError:
        pass


def samples(file, size, seed1):
    def sample(seed):
        if not size:
            return ''
        start = int(seed[:16], 16) % size
        file.seek(start)
        count = min(8, size - start)
        value = file.read(count)
        if len(value) != count:
            raise EOFError()
        return base64.b64encode(value).decode('ascii')

    inner = hashlib.md5(str(size).encode()).hexdigest()
    seed2 = hashlib.md5(inner.encode()).hexdigest()
    return dict(seed1=seed1, seed2=seed2, code1=sample(seed1), code2=sample(seed2))


def hashes(file, size, part_size, progress=None):
    """One bounded pass. hashlib handles final padding independently of h."""
    if part_size <= 0 and size:
        raise ValueError()
    file.seek(0)
    md5, sha, state = hashlib.md5(), hashlib.sha1(), Chain()
    parts = []
    for offset in range(0, size, part_size or 1):
        left = min(size - offset, part_size)
        part = dict(n=len(parts) + 1, size=left)
        if offset:
            part.update(offset=offset, h=state.h)
        local = hashlib.md5()
        while left:
            data = file.read(min(left, CHUNK))
            if not data:
                raise EOFError()
            md5.update(data)
            sha.update(data)
            state.update(data)
            local.update(data)
            left -= len(data)
        parts.append([part, base64.b64encode(local.digest()).decode('ascii')])
        if progress:
            progress(parts)
    return dict(md5=md5.hexdigest(), sha1=sha.hexdigest()), state.h, parts

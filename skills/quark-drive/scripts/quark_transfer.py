"""Resumable local jobs. Storage grants are never serialized."""
import base64
import hashlib
import json
import os
import re
import shutil
import sys
import time
import uuid
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path
from urllib.parse import urlencode

from quark_hash import hashes, samples, CHUNK
from quark_http import Error, NETWORK, atomic, backoff, clean, require

BLOCK = 4 * CHUNK


def name_for(name):
    name = re.split(r'[/\\]', name)[-1]
    name = re.sub(r'[\x00-\x1f<>:"/\\|?*\x7f\u202a-\u202e\u2066-\u2069]', '_', name)
    name = name.strip(' .') or 'download'
    if re.fullmatch(r'(?i:con|aux|prn|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)',
                    name.split('.')[0].rstrip()):
        name = '_' + name
    return limited_name(name)


def limited_name(name, suffix=''):
    encoding = 'utf-16-le' if os.name == 'nt' else 'utf8'
    limit = 510 if os.name == 'nt' else 255
    room = limit - len(suffix.encode(encoding))
    if room <= 0:
        return limited_name(name, suffix.partition(')')[0] + ')')
    return name.encode(encoding)[:room].decode(encoding, 'ignore').rstrip(' .') + suffix


def destination(folder, name, overwrite):
    target = folder / name
    path = target
    index = 0
    while not overwrite and os.path.lexists(path):
        index += 1
        path = folder / limited_name(target.stem, f' ({index})' + target.suffix)
    return path


def fingerprint(path):
    st = path.stat()
    return [st.st_size, st.st_mtime_ns, st.st_dev, st.st_ino, st.st_ctime_ns]


def state_path(client, job):
    require(str(uuid.UUID(job)) == job)
    return client.home / (job + '.json')


def chunks(f, count):
    while count:
        data = f.read(min(CHUNK, count))
        require(data, 'source_changed')
        count -= len(data)
        yield data


def fresh(grant, margin=0):
    expiry = grant.get('expiresAt')
    return expiry is None or expiry > (time.time() + margin) * 1000


def outcome(record):
    row = dict(jobId=record['id'], recordId=record['id'], status=record['status'],
               fileName=record['name'], size=record['size'], directory=record['directory'])
    row.update({k: record[k] for k in ('name', 'fid', 'instant', 'fullPath') if k in record})
    if record['direction'] == 'upload':
        row.update(fileSize=record['size'], instantUpload=record.get('instant', False))
        if record.get('fid'):
            row['fileId'] = record['fid']
    return row


def progress_event(client, amount, size, terminal=False):
    batch = getattr(client, 'batch', None)
    current, total = (batch['done'] + amount, batch['total']) if batch else (amount, size)
    percent = (200 * current + total) // (2 * total) if total else (100 if terminal else 0)
    print(json.dumps(dict(bytes=amount, size=size, current=current, total=total, percent=percent)),
          file=sys.stderr, flush=True)
    if batch and terminal:
        batch['done'] = current


@contextmanager
def track(job):
    try:
        yield
    except (KeyboardInterrupt, Error, OSError) as exc:
        uncertain = isinstance(exc, Error) and exc.code in (
            'network', 'missing_etag', 'outcome_unknown', 'inspect_destination', 'finish_pending',
            'publish_unconfirmed', 'completion_pending', 'transfer_cancelled', 'account_changed',
            'size_changed', 'transfer_changed', 'job_mismatch', 'unsafe_path')
        if not uncertain and job.s.get('phase') not in ('published', 'publishing', 'completed', 'success'):
            status = 'paused' if isinstance(exc, KeyboardInterrupt) else 'failed'
            try:
                job.c.api(job.remote + '/progress', dict(status=status, transferred=job.amount))
            except (Error, OSError, ValueError):
                pass  # Keep the original failure and the local phase for reconciliation.
        raise


class Job:
    def __init__(self, client, record, path=None, directory=None, overwrite=False, restarted=False):
        self.c, self.r = client, record
        self.id = record['id']
        self.local = state_path(client, self.id)
        self.remote = '/transfers/' + self.id
        self.upload = '/uploads/' + self.id
        self.amount = record.get('transferred', 0)
        self.tick = time.monotonic()
        self.put_proxy = set()
        self.grant = None
        self.direct = True
        self.s = {}
        with track(self):
            self.restore(client, record, path, directory, overwrite, restarted)

    def restore(self, client, record, path, directory, overwrite, restarted):
        if self.local.exists():
            self.s = json.loads(self.local.read_text('utf8'))
            require(self.s['origin'] == client.origin and self.s['size'] == record['size']
                    and self.s['direction'] == record['direction'], 'job_mismatch')
            self.path = Path(self.s['path'])
            if path:
                self.relink(path)
            if directory is not None:
                self.check_directory(directory, overwrite)
        else:
            self.s = dict(origin=client.origin, direction=record['direction'],
                          size=record['size'], extents={})
            if record['direction'] == 'upload':
                require(path, 'provide_file')
                self.path = Path(path).absolute()
                require(self.path.is_file() and not self.path.is_symlink(), 'source_changed')
                stamp = fingerprint(self.path)
                require(stamp[0] == record['size'] and
                        record.get('mtimeMs', stamp[1] // 1000000) == stamp[1] // 1000000,
                        'source_changed')
                self.s.update(stamp=stamp)
            else:
                folder = Path(directory or 'downloads').resolve()
                folder.mkdir(parents=True, exist_ok=True)
                name = name_for(clean(record['name'] or record['fid'], client.token))
                self.path = destination(folder, name, overwrite)
                self.s.update(overwrite=overwrite, restarted=restarted)
            self.s.update(path=str(self.path))
            self.save('created')
        self.size = self.s['size']
        print(json.dumps({'jobId': self.id, 'size': self.size}), file=sys.stderr, flush=True)

    def save(self, phase, **changes):
        self.s.update(changes, phase=phase)
        require(self.s == clean(self.s, self.c.token), 'unsafe_state')
        atomic(self.local, self.s)

    def check_directory(self, directory, overwrite=False):
        folder = Path(directory).resolve()
        if self.path.parent == folder:
            return
        if self.s['phase'] in ('published', 'completed') or self.matches_verified(self.path):
            return  # Already saved. Only the final service acknowledgement remains.
        folder.mkdir(parents=True, exist_ok=True)
        target = destination(folder, self.path.name, overwrite)
        changes = dict(path=str(target), overwrite=overwrite)
        old = None
        if self.s.get('partialIdentity'):
            old = self.partial_path()
            new = folder / ('.' + uuid.uuid4().hex + '.partial')
            with old.open('rb') as src:
                st = os.fstat(src.fileno())
                require(st.st_nlink == 1 and self.s['partialIdentity'] == [st.st_dev, st.st_ino],
                        'unsafe_path')
                with new.open('xb') as dst:
                    shutil.copyfileobj(src, dst, CHUNK)
                    dst.flush()
                    os.fsync(dst.fileno())
                    info = os.fstat(dst.fileno())
            changes.update(partialName=new.name, partialIdentity=[info.st_dev, info.st_ino])
            if self.s.get('publishedIdentity'):
                changes['publishedIdentity'] = [info.st_dev, info.st_ino, info.st_size]
        self.save(self.s['phase'], **changes)
        self.path = target
        if old and not old.is_symlink() and os.path.samestat(st, old.stat()):
            old.unlink()

    def relink(self, path):
        candidate = Path(path).absolute()
        if self.path == candidate and candidate.is_file() and fingerprint(candidate) == self.s['stamp']:
            return
        saved = self.s.get('digests') or {}
        require(candidate.is_file() and not candidate.is_symlink(), 'source_changed')
        stamp = fingerprint(candidate)
        require(stamp[0] == self.s['size'], 'source_changed')
        if not saved.get('md5') or not saved.get('sha1'):
            if candidate.name != self.path.name or stamp[1] // 1000000 != self.s['stamp'][1] // 1000000:
                raise Error('source_changed', recovery='Without digests, select the same filename, size and modification time. 摘要不全时请选择同名、同大小且修改时间一致的文件。')
            self.save(self.s['phase'], path=str(candidate), stamp=stamp, partSize=None)
            self.path = candidate
            return
        md5, sha1 = hashlib.md5(), hashlib.sha1()
        with candidate.open('rb') as f:
            for data in chunks(f, stamp[0]):
                md5.update(data)
                sha1.update(data)
        require(stamp == fingerprint(candidate) and md5.hexdigest() == saved['md5']
                and sha1.hexdigest() == saved['sha1'], 'source_changed')
        self.save(self.s['phase'], path=str(candidate), stamp=stamp)
        self.path = candidate

    def check(self):
        require(self.path.is_file() and not self.path.is_symlink() and
                fingerprint(self.path) == self.s['stamp'], 'source_changed')

    def post(self, step, **values):
        if step == 'pre':
            self.s['preSubmitted'] = True
        self.save(step)
        result = self.c.api(self.upload + '/' + step, values)['data']
        self.save(step + '_ok')
        return result

    def progress(self, amount, complete=False):
        self.amount = amount
        if not complete and time.monotonic() - self.tick < 1:
            return
        values = dict(transferred=amount)
        if complete:
            values.update(status='completed')
        record = self.c.api(self.remote + '/progress', values)['data']
        self.tick = time.monotonic()
        require(record['status'] != 'cancelled', 'transfer_cancelled')
        require(not complete or record['status'] == 'completed', 'completion_pending')
        progress_event(self.c, amount, self.size, complete)

    def scan(self, part_size, on_part=None):
        self.check()
        if self.s.get('partSize') != part_size:
            self.save('hashing')
            with self.path.open('rb') as f:
                digests, h, parts = hashes(f, self.size, part_size, on_part)
            self.check()
            self.save('hashed', digests=digests, h=h, parts=parts, partSize=part_size)

    def prepare(self, form):
        if form:
            self.scan(self.size)
        for i in range(3):
            challenge = self.post('start')
            with self.path.open('rb') as f:
                args = samples(f, self.size, challenge['seed1'])
            args.update(challengeId=challenge['challengeId'])
            if form:
                args.update(**self.s['digests'], formH=self.s['h'])
            self.check()
            try:
                data = self.post('pre', **args)
                self.r = data['record']
                return data.get('grant')
            except Error as err:
                if err.code != 'upload_challenge_expired' or i == 2:
                    raise
                backoff(i)

    def put(self, task):
        part, digest, grant = task
        n, length = part['n'], part['size']
        require(grant['size'] == length and grant['n'] == n, 'grant_mismatch')
        require(fresh(grant), 'expired')
        self.check()
        md5 = hashlib.md5()
        with self.path.open('rb') as f:
            f.seek(part.get('offset', 0))

            def body():
                for data in chunks(f, length):
                    md5.update(data)
                    yield data

            if n in self.put_proxy:
                require(length <= 95000000, 'direct_required')
                path = self.upload + f'/parts/{n}?' + urlencode({'attempt': self.r['attempt']})
                self.c.api(path, method='PUT', raw=body(), length=length)
                ack = None
            else:
                try:
                    with self.c.direct(grant, 'PUT', {'Content-Length': str(length)}, body()) as r:
                        if r.status in (401, 403):
                            raise Error('expired')
                        if not 200 <= r.status < 300:
                            if r.status in (405, 501) or 300 <= r.status < 400:
                                self.put_proxy.add(n)
                            raise Error('put_failed')
                        etag = r.getheader('ETag')
                        require(etag and len(etag) <= 1024 and '\n' not in etag and '\r' not in etag,
                                'missing_etag')
                        ack = dict(n=n, etag=etag)
                except NETWORK:
                    self.put_proxy.add(n)
                    raise Error('network') from None
        self.check()
        require(base64.b64encode(md5.digest()).decode() == digest, 'source_changed')
        return ack

    def send(self, pool, workers):
        form = self.size <= 10485760
        resumed = bool(self.r.get('attempt'))
        grant = None if resumed else self.prepare(form)
        self.check()
        if self.r['status'] == 'success':
            return
        attempt = self.r['attempt']
        size = self.r['partSize']
        # On large first attempts, hash the next group while storage accepts
        # the current one. Only the main thread writes the journal or sends ACKs.
        overlapping = not resumed and self.size > 104857600 and self.s.get('partSize') != size
        inflight = []
        sent = 0

        def drain():
            nonlocal sent
            if not inflight:
                return
            wait([f for f, _ in inflight])
            ack = [a for f, _ in inflight if (a := f.result())]
            self.check()
            if ack:
                self.post('ack', attempt=attempt, parts=ack)
            sent += sum(length for _, length in inflight)
            inflight.clear()
            self.save('uploaded', pending=[], sent=sent)
            self.progress(sent)

        def submit(group):
            drain()
            self.check()
            if form:
                require(grant, 'missing_grant')
                grants = [grant]
            else:
                grants = self.post('parts', attempt=attempt, parts=[p for p, _ in group])['grants']
            by_number = {g['n']: g for g in grants}
            require(set(by_number) == {p['n'] for p, _ in group}, 'grant_mismatch')
            self.save('put', pending=[p['n'] for p, _ in group])
            for p, d in group:
                inflight.append((pool.submit(self.put, (p, d, by_number[p['n']])), p['size']))

        def on_part(parts):
            if len(parts) % workers == 0:
                submit(parts[-workers:])

        self.scan(size, on_part if overlapping else None)
        parts = self.s['parts'] or [({'n': 1, 'size': 0}, '1B2M2Y8AsgTpgAmY7PhCfg==')]
        if not form and not self.r.get('reported') and (resumed or self.size <= 104857600):
            self.r = self.post('hash', attempt=attempt, **self.s['digests'])
            if self.r['status'] == 'success':
                return
        done = set()
        if resumed:
            for page in self.c.pages(self.upload + '/acknowledged', dict(attempt=attempt)):
                done.update(p['n'] for p in page['parts'])
        if overlapping:
            pending = parts[len(parts) // workers * workers:]
        else:
            pending = [(p, d) for p, d in parts if p['n'] not in done]
            sent = self.size - sum(p['size'] for p, _ in pending)
        for index in range(0, len(pending), workers):
            submit(pending[index:index + workers])
        drain()
        self.check()
        if not form and not self.r.get('reported'):
            self.r = self.post('hash', attempt=attempt, **self.s['digests'])
            if self.r['status'] == 'success':
                return
        self.check()
        self.r = self.post('finish', attempt=attempt)
        require(self.r['status'] == 'success', 'finish_pending')

    def reconcile(self):
        phase = self.s['phase']
        rejected = self.r['status'] == 'failed' and not self.r.get('recovery')
        self.r = self.c.api(self.remote + '/resume', {})['data']
        require(self.r['status'] != 'cancelled', 'transfer_cancelled')
        if self.r['direction'] == 'upload' and not self.r.get('attempt') and self.r['status'] != 'success':
            if self.r.get('restart') == 'discarded':
                self.save('discarded', pending=[], sent=0, preSubmitted=False)
                return
            # These local phases precede the first possible dispatch of pre.
            if rejected:
                self.save('resumed', preSubmitted=False)
            elif self.s.get('preSubmitted') or phase not in (
                    'created', 'hashing', 'hashed', 'start', 'start_ok', 'discarded', 'resumed'):
                raise Error('inspect_destination')
        self.save('resumed')

    def run_upload(self, workers, resume=False):
        with track(self):
            return self.finish_upload(workers, resume)

    def finish_upload(self, workers, resume):
        self.check()
        if resume:
            self.reconcile()
        with ThreadPoolExecutor(workers) as pool:
            attempts = {}
            while True:
                if self.r['status'] == 'success':
                    break
                try:
                    self.send(pool, workers)
                    break
                except Error as err:
                    group = tuple(self.s.get('pending', []))
                    i = attempts.get(group, 0)
                    if (i >= 3 or err.details.get('upstreamCode') in (32003, 32004) or
                            err.code not in ('expired', 'put_failed', 'missing_etag', 'network',
                                             'finish_pending') and err.details.get('upstreamCode') != 43006):
                        raise
                    attempts[group] = i + 1
                    backoff(i)
                    self.reconcile()
        self.check()
        self.save('success')
        progress_event(self.c, self.size, self.size, True)
        return dict(outcome(self.r), instant=self.r.get('instant', False))

    def authorize(self):
        if self.direct and (not self.grant or not fresh(self.grant, 300)):
            try:
                for _ in range(2):
                    self.grant = self.c.api('/downloads/' + self.id + '/grant', {})['data']
                    require(self.grant['size'] == self.size and self.grant['fid'] == self.r['fid'],
                            'file_changed')
                    if fresh(self.grant, 300):
                        break
                if not fresh(self.grant):
                    self.direct = False
            except Error as e:
                if e.status != 403:
                    raise
                self.direct = False

    @contextmanager
    def read_response(self, headers, metadata=False):
        headers = {**headers, 'Accept-Encoding': 'identity'}
        if self.direct and not metadata:
            with self.c.direct(self.grant, 'GET', headers) as reply:
                yield reply
            return
        path = '/api/v1/downloads/' + self.id + '/content'
        with self.c.service(path + ('?metadata=true' if metadata else ''), headers=headers) as reply:
            if reply.status >= 400 and reply.status != 416:
                self.c.response_error(reply)
            yield reply

    def get(self, start):
        stop = min(start + BLOCK, self.size)
        headers = {'Range': f'bytes={start}-{stop - 1}'}
        if self.s.get('validator'):
            headers['If-Range'] = self.s['validator']
        with self.read_response(headers) as r:
            if r.status == 200:
                raise Error('whole')
            if r.status == 416:
                require(r.getheader('Content-Range') == f'bytes */{self.size}', 'size_changed')
                raise Error('whole')
            if r.status != 206:
                raise Error('range_failed', r.status)
            require(r.getheader('Content-Range') == f'bytes {start}-{stop - 1}/{self.size}'
                    and r.getheader('Content-Encoding', 'identity') == 'identity', 'bad_range')
            validator = r.getheader('ETag') or r.getheader('Last-Modified')
            data = r.read(stop - start + 1)
            require(len(data) == stop - start, 'truncated')
            return start, data, validator

    def write_full(self, f):
        with self.read_response({}) as r:
            require(r.status == 200 and not r.getheader('Content-Range') and
                    r.getheader('Content-Encoding', 'identity') == 'identity', 'bad_response')
            self.save('replacing', extents={}, validator=None)
            f.seek(0)
            f.truncate()
            for start in range(0, self.size, BLOCK):
                data = r.read(min(BLOCK, self.size - start))
                require(len(data) == min(BLOCK, self.size - start), 'truncated')
                f.write(data)
                self.s['extents'][str(start)] = hashlib.sha256(data).hexdigest()
                self.progress(f.tell())
            require(not r.read(1), 'size_changed')
            f.flush()
            os.fsync(f.fileno())
            self.save('downloaded', validator=r.getheader('ETag') or r.getheader('Last-Modified'))

    def download_ranges(self, f, pool, workers):
        extents = self.s['extents']
        pending = []
        amount = 0
        for start in range(0, self.size, BLOCK):
            count = min(BLOCK, self.size - start)
            if str(start) in extents:
                f.seek(start)
                data = f.read(count)
                if len(data) == count and hashlib.sha256(data).hexdigest() == extents[str(start)]:
                    amount += count
                    continue
                del extents[str(start)]
            pending.append(start)
        self.save('downloading')
        index = 0
        while index < len(pending):
            # A resumed proxy may require byte zero to pin the representation
            # before it accepts any nonzero ranges.
            width = 1 if index == 0 and pending[0] == 0 and not self.s.get('validator') else workers
            group = pending[index:index + width]
            index += len(group)
            for retry in range(4):
                self.authorize()
                futures = [pool.submit(self.get, offset) for offset in group]
                try:
                    results = [future.result() for future in futures]
                    break
                except (Error, *NETWORK) as err:
                    wait(futures)
                    errors = [f.exception() for f in futures]
                    for code in ('account_changed', 'transfer_cancelled', 'transfer_changed'):
                        for failure in errors:
                            if isinstance(failure, Error) and failure.code == code:
                                raise failure
                    if isinstance(err, Error):
                        if err.code == 'whole':
                            return self.write_full(f)
                        if err.code == 'size_changed':
                            raise
                    if retry == 3:
                        raise
                    if self.direct:
                        if isinstance(err, Error) and err.status in (401, 403) and retry == 0:
                            self.grant = None
                        else:
                            self.direct = False
                    backoff(retry)
            for offset, data, validator in results:
                if 'validator' not in self.s or self.s['validator'] is None and not extents:
                    self.s['validator'] = validator
                require(self.s.get('validator') == validator, 'transfer_changed')
                f.seek(offset)
                f.write(data)
                amount += len(data)
                extents[str(offset)] = hashlib.sha256(data).hexdigest()
            f.flush()
            os.fsync(f.fileno())
            self.save('downloading')
            self.progress(amount)

    def partial_path(self):
        # The first version used the job ID as its partial's name. Only
        # reuse that name for a journal with an established identity.
        if self.s.get('partialIdentity'):
            name = self.s.get('partialName', '.' + self.id + '.partial')
            require(re.fullmatch(r'\.[a-f0-9-]+\.partial', name), 'unsafe_path')
        else:
            # An interrupted exclusive create can leave an unowned file.
            # Do not open or remove it, even when it is empty.
            name = '.' + uuid.uuid4().hex + '.partial'
            self.save('reserved', partialName=name)
        partial = self.path.with_name(name)
        require(partial != self.path and not partial.is_symlink(), 'unsafe_path')
        return partial

    def matches_verified(self, path):
        if path.is_symlink() or not path.is_file():
            return False
        st = path.stat()
        return self.s.get('publishedIdentity') == [st.st_dev, st.st_ino, st.st_size]

    def discard_changed(self):
        if self.s.get('partialIdentity'):
            path = self.partial_path()
            if path.exists():
                st = path.stat()
                require(path.is_file() and st.st_nlink == 1 and
                        self.s['partialIdentity'] == [st.st_dev, st.st_ino], 'unsafe_path')
                path.unlink()
        self.save('changed', extents={}, partialIdentity=None, validator=None)

    def receive(self, partial, workers):
        identity = self.s.get('partialIdentity')
        if identity:
            require(partial.is_file() and not partial.is_symlink(), 'unsafe_path')
        with partial.open('r+b' if identity else 'x+b') as f, ThreadPoolExecutor(workers) as pool:
            st = os.fstat(f.fileno())
            actual = [st.st_dev, st.st_ino]
            require(st.st_nlink == 1 and (not identity or identity == actual), 'unsafe_path')
            self.save('open', partialIdentity=actual)
            self.download_ranges(f, pool, workers)
            f.truncate(self.size)
            f.flush()
            os.fsync(f.fileno())
            require(os.fstat(f.fileno()).st_size == self.size, 'size_changed')
        self.save('verified', publishedIdentity=[*actual, self.size], path=str(self.path))

    def publish(self, partial, resume):
        require(self.matches_verified(partial) and partial.stat().st_nlink == 1, 'unsafe_path')
        if resume:
            # Identity alone cannot detect an in-place change while stopped.
            with partial.open('rb') as f:
                for start in range(0, self.size, BLOCK):
                    digest = hashlib.sha256(f.read(min(BLOCK, self.size - start))).hexdigest()
                    require(digest == self.s['extents'].get(str(start)), 'file_changed')
        record = self.c.api('/downloads/' + self.id + '/publish', {'size': self.size})['data']
        require(record['status'] == 'publishing', 'publish_unconfirmed')
        self.save('publishing')
        require(self.matches_verified(partial) and partial.stat().st_nlink == 1, 'unsafe_path')
        if self.s['overwrite'] or os.name == 'nt':
            (os.replace if self.s['overwrite'] else os.rename)(partial, self.path)
        else:
            # link is atomic and fails rather than clobbering a racing writer.
            os.link(partial, self.path)
            partial.unlink()
        self.save('published')

    def run_download(self, workers, resume=False):
        try:
            with track(self):
                return self.finish_download(workers, resume)
        except Error as error:
            if error.code != 'transfer_cancelled':
                raise
            self.save('cancelled')
            return dict(jobId=self.id, status='cancelled', error='transfer_cancelled')

    def finish_download(self, workers, resume):
        phase = self.s['phase']
        if phase == 'changed':
            raise Error('transfer_changed')
        if phase == 'cancelled' or self.r['status'] == 'cancelled':
            raise Error('transfer_cancelled')
        recovering = phase in ('verified', 'publishing', 'published', 'completed')
        require(recovering or self.r['status'] != 'publishing', 'original_checkpoint_required')
        if resume and recovering and self.r['status'] in ('paused', 'failed'):
            self.r = self.c.api(self.remote + '/resume', {})['data']
        if resume and not recovering:
            self.reconcile()
            if not self.s.get('validator'):
                # Without an object validator the saved checksums establish
                # local integrity only. Fetch again from byte zero.
                self.s['extents'] = {}
        partial = self.partial_path()
        if phase == 'publishing' and self.matches_verified(self.path):
            # A crash may have occurred between link and unlink on POSIX.
            if partial.exists() and partial.samefile(self.path):
                partial.unlink()
            self.save('published')
        if self.s['phase'] not in ('published', 'completed'):
            if not recovering:
                self.receive(partial, workers)
            self.publish(partial, recovering)
        require(self.matches_verified(self.path), 'destination_changed')
        if self.s['phase'] != 'completed':
            self.progress(self.size, True)
            self.save('completed')
        return dict(outcome(self.r), status='completed', path=str(self.path), filePath=str(self.path))

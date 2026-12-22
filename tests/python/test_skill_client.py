import hashlib
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

SCRIPTS = Path(__file__).resolve().parents[2] / 'skills/quark-drive/scripts'
sys.path.insert(0, str(SCRIPTS))
from quark_agent import detect_agent
from quark_transfer import name_for
from quark_http import Error, checked

MIB = 1 << 20
SIZE = (2 << 30) + 131
ZERO_SHA1 = '18ac90096481dc24931491800841ef7e87e5ef6f'  # SIZE zero bytes
PART = (32 << 20) + 7
ZERO = bytes(MIB)
PAT = 'qdm_' + 'z' * 43
PRIVATE = 'private-storage-fixture'
NOTICE = dict(kind='membership', text='Review limits', url='https://pan.quark.cn/member?source=drive')
ANCESTORS = [dict(fid='root', name='Root'),
             dict(fid='reports', name='Reports https://pan.quark.cn/s/test?source=drive')]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status=200, body=b'', headers=None):
        self.send_response(status)
        self.send_header('Content-Length', str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def data(self, data, **more):
        self.reply(200, json.dumps(dict(data=data, **more)).encode())

    def grant(self, n, length):
        return dict(n=n, url=f'{self.server.state.storage}/storage/{n}?signature={PRIVATE}',
                    headers={'X-Storage': PRIVATE}, size=length, expiresAt=None)

    def dispatch(self):
        s = self.server.state
        path = urlsplit(self.path).path
        op = path.split('/')[-1]
        query = parse_qs(urlsplit(self.path).query)
        length = int(self.headers.get('Content-Length', '0'))
        if self.server is s.direct:
            if self.headers.get('Authorization') or self.headers.get('X-Storage') != PRIVATE:
                s.leak = True
                return self.reply(400)
            if s.redirect:
                s.redirect = False
                return self.reply(302, headers={'Location': s.service + '/trap'})
            if s.expire:
                s.expire = False
                while length:
                    chunk = self.rfile.read(min(MIB, length))
                    if not chunk:
                        return
                    length -= len(chunk)
                return self.reply(403)
        else:
            if path == '/trap' or self.headers.get('Authorization') != 'Bearer ' + s.pat:
                s.leak = True
                return self.reply(400)
        if self.command == 'PUT':
            n = int(op)
            if length != min(PART, s.size - (n-1) * PART):
                s.invalid = True
            while length:
                chunk = self.rfile.read(min(MIB, length))
                if not chunk:
                    return
                if chunk != ZERO[:len(chunk)]:
                    s.invalid = True
                length -= len(chunk)
            s.puts.append(n)
            s.stored.add(n)
            if s.change:
                with s.source.open('ab') as f:
                    f.write(b'x')
            if self.server is s.direct:
                return self.reply(headers={'ETag': '"part"'})
            s.proxy += 1
            s.done.add(n)
            return self.data(dict(n=n, etag='"part"'))
        if self.command == 'GET' and (op == 'content' or self.server is s.direct):
            if self.server is not s.direct:
                s.proxy_paths.append(path)
                if self.headers.get('Accept-Encoding') != 'identity':
                    s.invalid = True
                if '/downloads/' in path:
                    if path != '/api/v1/downloads/' + s.r['id'] + '/content':
                        return self.reply(404)
                    if s.content_errors and self.headers.get('Range') != 'bytes=0-4194303':
                        code = s.content_errors.pop(0)
                        return self.reply(409, json.dumps({'error': {'code': code}}).encode())
                    if s.needs_zero:
                        if not self.headers.get('Range', '').startswith('bytes=0-'):
                            return self.reply(409, b'{"error":{"code":"transfer_changed"}}')
                        time.sleep(.04)
                        s.needs_zero = False
            if 'metadata=true' in self.path:
                self.send_response(200)
                self.send_header('Content-Length', str(s.size))
                self.end_headers()
                return
            if s.resized:
                s.size = 1000
                return self.reply(416, headers={'Content-Range': 'bytes */1000'})
            if self.server is not s.direct:
                s.proxy += 1
            if s.whole:
                return self.reply(200, bytes(s.size))
            a, b = map(int, re.findall(r'\d+', self.headers['Range']))
            s.ranges.append(a)
            self.send_response(206)
            self.send_header('Content-Length', str(b - a + 1))
            self.send_header('Content-Range', f'bytes {a}-{b}/{s.size}')
            if not s.no_validator:
                self.send_header('ETag', '"v1"')
            self.end_headers()
            for i in range(a, b + 1, MIB):
                self.wfile.write(ZERO[:min(MIB, b - i + 1)])
            return
        data = json.loads(self.rfile.read(length)) if length else {}
        r = s.r
        if op == 'openapi.json':
            return self.reply(200, json.dumps({'paths': {
                '/api/v1/share': {'post': {'operationId': 'share.create'}},
                '/api/v1/check': {'post': {'operationId': 'organize.check'}},
                '/api/v1/rename': {'post': {'operationId': 'rename.submit'}},
                '/api/v1/files/{fid}': {'get': {'operationId': 'files.metadata'}}
            }}).encode())
        if op == 'share':
            return self.data(dict(url='https://pan.quark.cn/s/a', passcode='AB12', headers=PRIVATE))
        if op == 'check':
            return self.data(s.outcome)
        if op == 'preview':
            s.preview = data
            return self.data(dict(batchId=data['batchId'], planId='plan', action='submit',
                                  confirmation={'confirmationId': 'approve'}))
        if op == 'rename':
            s.submitted = data
            return self.data(dict(status='running', batchId=data['batchId']))
        if op == 'a%7Cb':
            return self.data(dict(fid='a|b'))
        if op == 'transfers':
            s.queries.append(query)
            return self.data(dict(items=[r]))
        if self.command == 'DELETE':
            return self.data(dict(deleted=True))
        if op == 'status':
            return self.reply(307, headers={'Location': s.storage + '/trap'})
        if op in ('files', 'search'):
            s.queries.append(query)
            last = 'cursor' in query
            rows = s.pages[int(last)]
            if rows is None:
                return self.reply(400, b'{"error":{"code":"invalid_input"}}')
            if 'minBytes' in query:
                rows = [v for v in rows if v.get('size', -1) >= int(query['minBytes'][0])]
            if 'maxBytes' in query:
                rows = [v for v in rows if v.get('size', float('inf')) <= int(query['maxBytes'][0])]
            extras = {}
            if op == 'search' and last and query.get('quiet') != ['true']:
                extras.update(notice=s.notice)
            return self.data(dict(files=rows, hasMore=not last, **getattr(s, 'meta', {})), **({} if last else {'nextCursor': 'page2'}), **extras)
        if op in ('uploads', 'downloads'):
            s.creates += 1
            s.requests.append(data)
            key = self.headers['Idempotency-Key']
            if key in s.keys:
                existing = dict(kind='transfer', id=s.keys[key])
                return self.reply(409, json.dumps(dict(error=dict(code='conflict', existing=existing))).encode())
            if s.r:
                s.resized = False
            s.size = data.get('size', s.size)
            s.r = dict(name=data.get('name', '../../CON .txt'), size=s.size,
                       id=str(uuid.uuid4()), status='pending', directory=data.get('directory', False),
                       direction=op[:-1], fid='test')
            if 'mtimeMs' in data:
                s.r['mtimeMs'] = data['mtimeMs']
            if 'replaces' in data:
                s.r['replaces'] = data['replaces']
            if s.r['directory']:
                s.r['status'] = 'success'
            s.created.append((data, s.r['id']))
            s.keys[key] = s.r['id']
            s.began = time.monotonic()
            if s.drop_create:
                s.drop_create = False
                self.close_connection = True
                return
            return self.data(dict(record=s.r, jobId=s.r['id']))
        if op == 'publish':
            s.publishes += 1
            if data != {'size': r['size']} or path != '/api/v1/downloads/' + r['id'] + '/publish':
                s.invalid = True
            if s.guard and s.guard.read_bytes() != b'old':
                s.invalid = True
            if s.cancel == 'first':
                s.cancel_result = s.try_cancel()
            if r['status'] == 'cancelled':
                s.elapsed = time.monotonic() - s.began
                return self.reply(409, b'{"error":{"code":"transfer_cancelled"}}')
            r['status'] = 'publishing'
            if s.cancel == 'last':
                s.cancel_result = s.try_cancel()
            if s.drop_publish:
                s.drop_publish -= 1
                self.close_connection = True
                return
            if s.publish_code != 200:
                return self.reply(s.publish_code, json.dumps(dict(data=r)).encode())
            return self.data(r)
        if self.command == 'GET' and '/transfers/' in path and op != r.get('id'):
            return self.reply(404, b'{"error":{"code":"not_found"}}')
        if op == 'grant':
            s.grants += 1
            if s.deny:
                return self.reply(403, b'{"error":{"code":"forbidden"}}')
            return self.data(dict(**self.grant(0, s.size), fid='test', name=r['name']))
        if op == 'start':
            s.starts += 1
            return self.data(dict(challengeId=str(uuid.uuid4()), seed1='1' * 32))
        if op == 'pre':
            quota = s.quota.pop(0) if isinstance(s.quota, list) else s.quota
            if quota:
                error = dict(code='upstream', upstream=dict(code=quota, message='Limit reached'), notice=s.notice)
                return self.reply(502, json.dumps({'error': error}).encode())
            if s.challenge_expired:
                s.challenge_expired = False
                return self.reply(409, b'{"error":{"code":"upload_challenge_expired"}}')
            form = s.size <= 10 * MIB
            if form != ('formH' in data) or not all(k in data for k in ['seed2', 'code1', 'code2']):
                s.invalid = True
            r.update(partSize=s.size if form else PART, attempt=str(uuid.uuid4()), reported=form)
            r.pop('restart', None)
            if s.instant:
                r.update(status='success', instant=True, fullPath='Drive/Folder')
                notice = s.notice.pop(0) if isinstance(s.notice, list) else s.notice
                return self.data(dict(record=r), notice=notice)
            return self.data(dict(record=r, grant=self.grant(1, s.size)))
        if op == 'hash':
            r['reported'] = True
            s.digest = data['sha1']
        if op == 'parts':
            for p in data['parts']:
                if (p['n'] != 1 and (len(p.get('h', [])) != 5 or p.get('offset') != (p['n']-1)*PART)
                        or 'md5' in p):
                    s.invalid = True
            return self.data({'grants': [self.grant(p['n'], p['size']) for p in data['parts']]})
        if op == 'ack':
            for p in data['parts']:
                s.done.add(p['n'])
                if p['etag'] != '"part"':
                    s.invalid = True
            return self.data(dict(accepted=len(data['parts'])))
        if op == 'acknowledged':
            return self.data({'parts': [dict(n=n, etag='"part"') for n in s.done]})
        if op == 'finish':
            if not r['reported'] or len(s.done) != max(1, (s.size+PART-1)//PART):
                s.invalid = True
            r.update(status='success')
        if op == 'resume':
            s.resumes += 1
            s.needs_zero = s.no_validator
            if r['status'] == 'publishing':
                return self.reply(409, b'{"error":{"code":"transfer_finishing"}}')
            s.done.update(s.stored)
        if op == 'resume' and r['direction'] == 'upload' and s.size <= 10*MIB and not s.done:
            if r.pop('attempt', None) and not s.unknown:
                r['restart'] = 'discarded'
        if op == 'progress':
            if data.get('status') == 'completed':
                if r['status'] != 'publishing':
                    s.invalid = True
                s.elapsed = time.monotonic() - s.began
                s.completions += 1
            else:
                s.progress += 1
            r.update(data)
        return self.data(r)

    def handle_request(self):
        try:
            self.dispatch()
        except (ConnectionError, BrokenPipeError):
            pass

    do_POST = do_GET = do_PUT = do_DELETE = handle_request


class ClientTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.source = self.work / 'source.bin'
        self.state = self.work / 'state'
        self.output = self.work / 'out'
        self.source.write_bytes(bytes(131))
        self.size = 10 * MIB + 17
        self.invalid = self.leak = self.expire = self.deny = self.change = self.redirect = False
        self.instant = self.challenge_expired = self.whole = self.resized = False
        self.proxy = self.grants = 0
        self.created, self.puts, self.done, self.ranges = [], [], set(), []
        self.stored = set()
        self.keys = {}
        self.requests = []
        self.publishes = self.creates = self.completions = self.progress = self.drop_publish = 0
        self.guard = self.cancel = None
        self.drop_create = False
        self.publish_code = 200
        self.pages = [[{'fid': '1', 'name': PAT}], [{'fid': '2', 'headers': PRIVATE}]]
        self.notice = {'kind': 'limit', 'text': 'fixture'}
        self.content_errors, self.proxy_paths, self.queries = [], [], []
        self.no_validator = self.needs_zero = self.unknown = False
        self.quota = self.starts = self.resumes = 0
        self.r = {}
        self.pat = PAT
        self.direct, self.storage = self.serve()
        _, self.service = self.serve()

    def serve(self):
        http = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        http.state = self
        threading.Thread(target=http.serve_forever, args=(.05,), daemon=True).start()
        self.addCleanup(http.server_close)
        self.addCleanup(http.shutdown)
        return http, f'http://127.0.0.1:{http.server_port}'

    def check_clean(self, text):
        self.assertFalse(any(x in text for x in (PAT, PRIVATE, 'signature=')))

    def tearDown(self):
        self.assertFalse(self.leak or self.invalid)
        for path in self.state.glob('*'):
            self.check_clean(path.read_text('utf8'))

    def try_cancel(self):
        if self.r['status'] == 'publishing':
            return 409, 'transfer_finishing'
        self.r['status'] = 'cancelled'
        return 200, 'cancelled'

    def start(self, *args, crash=None):
        command = [str(SCRIPTS/'quark_drive.py')]
        if crash:
            command = [str(Path(__file__).with_name('interrupt_skill.py')), crash]
        proc = subprocess.Popen([sys.executable, *command, *map(str, args)],
                                env=dict(os.environ, QUARK_DRIVE_URL=self.service, QUARK_DRIVE_TOKEN=PAT,
                                         QUARK_DRIVE_STATE=str(self.state)),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(proc.kill)
        return proc

    def cli(self, *args, code=0):
        p = self.start(*args)
        out, err = p.communicate(timeout=90)
        self.check_clean(out + err)
        self.assertEqual(p.returncode, code, (out, err))
        return json.loads(out)

    def test_detect_host(self):
        for env, expected in [({}, None), ({'AI_AGENT': 'codex'}, 'codex'),
                              ({'CODEX_THREAD_ID': '', 'CLAUDECODE': '1'}, 'claudecode'),
                              ({'ARK_MODEL_ID': ''}, 'arkclaw'), ({'QODER_RUNNING_ENV': 'cloud'}, 'qoder'),
                              ({'OPENCODE': '', 'OPENCODE_PID': '', 'QWENWORK_SESSION_ID': ''}, None),
                              ({'HOSTNAME': 'maxclaw-1', 'AGENT_TYPE': 'claw'}, 'maxclaw')]:
            self.assertEqual(detect_agent(env, '/tmp', '/tmp'), expected)
        self.assertEqual(detect_agent({}, '/tmp', '/.grok/skills/x'), 'grok')

    def test_upload_preflight_and_alias(self):
        missing = self.work / 'missing'
        self.assertEqual(self.cli('upload', self.source, missing, code=1)['path'], str(missing))
        self.assertEqual(self.creates, 0)
        self.instant = True
        result = self.cli('upload', self.source, '--file-path', self.source)
        self.assertEqual(self.creates, 1)
        self.assertEqual(self.requests[0].get('agentId'), detect_agent())
        self.assertEqual(result['fileNames'], ['source.bin'])
        self.assertEqual(result['totalSize'], 131)
        self.assertEqual(result['instantUploadCount'], 1)
        self.assertEqual(result['fullPath'], 'Drive/Folder')
        self.assertNotIn('notices', self.cli('resume', result['recordId']))

    def test_last_terminal_and_batch_progress(self):
        second = self.work / 'second'
        second.write_bytes(b'xyz')
        self.instant = True
        for final in (None, dict(kind='member_hint', text='')):
            self.notice = [NOTICE, final]
            p = self.start('upload', self.source, second)
            out, err = p.communicate(timeout=15)
            result = json.loads(out)
            self.assertEqual(p.returncode, 0, result)
            self.assertEqual(result.get('notices'), [final] if final else None)
            events = [v for v in map(json.loads, err.splitlines()) if 'percent' in v]
            self.assertEqual([v['current'] for v in events], [131, 134])
            self.assertEqual(events[-1]['total'], 134)
            self.assertEqual(events[-1]['percent'], 100)

    def test_batch_failure_preserves_successes(self):
        self.instant = True
        self.quota = [0]*21 + [32004]
        files = []
        for i in range(22):
            path = self.work / str(i)
            path.write_bytes(b'abc')
            files.append(path)
        result = self.cli('upload', *files, code=1)
        self.assertEqual(result['successCount'], 21)
        self.assertEqual(result['failedCount'], 1)
        self.assertEqual(result['upstreamCode'], 32004)
        self.assertIn('single-file', result['recovery'])
        self.assertEqual(len(result['fids']), 20)
        self.assertEqual(len(result['fileNames']), 20)
        self.assertEqual(len(Path(result['report']).read_text('utf8').splitlines()), 22)

    def test_download_directory_failure(self):
        result = self.cli('download', '--fid', 'test', '--output', self.source, code=1)
        self.assertEqual(result['errors'][0]['error'], 'download_io')
        self.assertEqual(self.r['status'], 'failed')
        self.cli('resume', self.r['id'], '--output-dir', self.output)
        self.assertEqual(self.r['status'], 'completed')

    def test_download_interrupt(self):
        p = self.start('download', 'test', '--output', self.output, crash='interrupt-after-open')
        p.communicate(timeout=15)
        self.assertEqual(p.returncode, 130)
        self.assertEqual(self.r['status'], 'paused')
        self.cli('resume', self.r['id'])
        self.assertEqual(self.r['status'], 'completed')

    def test_pause_and_reselect(self):
        proc = self.start('upload', self.source, crash='interrupt-before-hashing')
        proc.communicate(timeout=15)
        self.assertEqual(proc.returncode, 130)
        self.assertEqual(self.r['status'], 'paused')
        moved = self.work / 'sub'
        moved.mkdir()
        new = self.source.rename(moved / self.source.name)
        self.cli('resume', '--record-id', self.r['id'], '--file-path', new)
        self.assertEqual(self.r['status'], 'success')

    def test_missing_checkpoint_active(self):
        self.source.write_bytes(bytes(11*MIB))
        job = self.crash_job('before-put', 'upload', self.source)
        (self.state/(job+'.json')).unlink()
        self.cli('resume', job, '--file', self.source)
        self.assertEqual(self.starts, 1)
        self.assertEqual(self.r['status'], 'success')

    def test_download_aliases_and_cleanup(self):
        self.assertEqual(name_for('a'*240), 'a'*240)
        result = self.cli('download', '--fid', 'test', '--output-dir', self.output)
        self.assertEqual(result['successCount'], 1)
        path = Path(result['filePath'])
        self.assertTrue(path.exists())
        self.assertEqual(self.cli('list')['result']['totalCount'], 1)
        job = result['recordId']
        self.assertEqual(self.cli('delete-record', '--record-id', job)['result']['recordId'], job)
        self.assertTrue(path.exists())
        self.assertFalse(list(self.state.glob('*.json')))

    def test_artifacts(self):
        self.pages = [[], []]
        empty = self.cli('find', '--keyword', 'empty')
        self.assertEqual(Path(empty['report']).read_bytes(), b'')
        self.pages = [[{'fid': 'x'}], None]
        page = self.cli('find', '--page-size', 1, '--single-page')['result']
        self.assertEqual(page['parent_fid'], '0')
        self.assertTrue(page['hasMore'])
        self.assertEqual(self.queries[-1]['pageSize'], ['1'])
        before = set(self.state.iterdir())
        self.assertNotIn('report', self.cli('find', '--all', code=2))
        self.assertEqual(set(self.state.iterdir()), before)
        self.pages = [[dict(fid=str(i)) for i in range(6)], [dict(fid='0')]]
        self.meta = dict(total=8, checkAllLink='https://pan.quark.cn/a', browse_hint='Open')
        result = self.cli('find', '--keyword', 'x')['result']
        self.assertEqual(len(result['file_list']), 5)
        self.assertEqual(result['count'], 6)
        self.assertEqual(result['total'], 8)
        self.assertEqual(result['check_all_link'], self.meta['checkAllLink'])
        self.assertEqual(result['browse_hint'], 'Open')

    def test_rename_context_and_validation(self):
        file = self.work / 'input.json'
        item = dict(fid='a', old_name='old', new_name='new', parent_fid='p', skip=False)
        file.write_text(json.dumps([item, dict(item, fid='b', skip=True)]))
        preview = self.cli('rename', file)
        self.assertEqual(self.preview['items'], json.loads(file.read_text()))
        file.write_text(json.dumps([item, dict(item, fid='b', skip=False)]))
        self.cli('rename', file, '--approve', preview['report'], code=2)
        file.write_text(json.dumps([item, dict(item, new_name='')]))
        result = self.cli('rename', file, '--batch-id', '', code=1)['result']
        self.assertEqual(result['result_status'], 'NEEDS_REWORK')
        self.assertEqual(result['error_count'], 3)
        self.assertEqual(result['errors'][-1]['first_index'], 0)

    def test_call_outcomes(self):
        share = self.cli('call', 'share.create')
        self.assertEqual(share['result']['data']['passcode'], 'AB12')
        self.assertEqual(json.loads(Path(share['report']).read_text())['data']['passcode'], 'AB12')
        for self.outcome in (dict(status='failed'), dict(outcome='timeout'),
                             dict(candidates=[dict(errors=[dict(code='INVALID')])])):
            self.assertEqual(self.cli('call', 'organize.check', code=1)['failed'], 1)

    def test_workspace(self):
        task = Path(self.cli('init', '--base-dir', self.work)['result']['task_dir'])
        file = task / 'plan.json'
        file.write_text(json.dumps(dict(version=4, new_folders=[], operations=[])))
        args = ['check', '--task-dir', task]
        self.assertEqual(self.cli(*args, *(['--proposal-file', file]*101))['result']['proposal_count'], 101)
        file.write_text(json.dumps(dict(version=4, new_folders=[], operations=[dict(op='move', to='s_x', items=[])])))
        self.assertEqual(self.cli(*args, '--proposal', file, code=1)['failed'], 1)

    def test_small(self):
        self.challenge_expired = True
        self.expire = True
        result = self.cli('upload', self.source)
        self.assertEqual(result['files'], [{'name': self.source.name, 'fid': 'test'}])
        self.assertEqual(json.loads(Path(result['report']).read_text())['fid'], 'test')
        self.assertEqual(self.cli('resume', result['lastJobId'])['result']['fid'], 'test')
        self.assertEqual(self.puts, [1])
        self.instant = True
        self.source.write_bytes(b'')
        self.cli('upload', self.source)
        self.assertEqual(self.puts, [1])

    def test_pairing(self):
        folder = self.work / 'private'
        env = {k: v for k, v in os.environ.items() if not k.startswith('QUARK_DRIVE_')}
        env.update(QUARK_DRIVE_CONFIG=str(folder / 'config.json'), QUARK_DRIVE_STATE=str(self.state))
        def run(*args):
            return subprocess.run([sys.executable, str(SCRIPTS / 'quark_drive.py'), *map(str, args)],
                                  env=env, capture_output=True, text=True, timeout=60)
        missing = run('status')
        self.assertEqual(missing.returncode, 2)
        self.assertIn('connect', json.loads(missing.stdout)['recovery'])
        self.assertEqual(run('connect', '--url', 'http://example.org').returncode, 2)
        result = run('connect', '--url', self.service)
        saved = json.loads((folder / 'connection.json').read_text())
        self.assertNotIn(saved['token'], result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout)['code'], hashlib.sha256(saved['token'].encode()).hexdigest())
        self.assertRegex(saved['token'], r'^qdm_[A-Za-z0-9_-]{43}$')
        self.assertEqual([p.name for p in folder.iterdir()], ['connection.json'])
        # The saved file passes the client's own privacy check and works for a transfer.
        self.pat = saved['token']
        result = run('upload', self.source)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.puts, [1])

    def test_changed(self):
        self.change = True
        result = self.cli('upload', self.source, code=1)
        self.assertIn('source_changed', Path(result['report']).read_text())
        self.assertEqual(self.cli('resume', self.r['id'], code=1)['error'], 'source_changed')
        self.assertFalse(self.done)

    def test_network_policy(self):
        for url in ['http://example.org', 'https://bad@example.org', 'http://localhost.evil.org']:
            with self.assertRaises(Error):
                checked(url)
        self.cli('status', code=1)
        self.cli('status', '--token', PAT, code=2)
        self.redirect = True
        self.cli('upload', self.source)
        self.assertEqual(self.proxy, 1)

    def test_rename_and_call(self):
        file = self.work / 'input.json'
        file.write_text(json.dumps({'fid': 'a|b'}))
        output = self.cli('call', 'files.metadata', '--input', file)
        self.assertEqual(output['result']['data']['fid'], 'a|b')
        items = [{'fid': str(i), 'old_name': str(i), 'new_name': str(i)+'x'} for i in range(5000)]
        file.write_text(json.dumps(items))
        batch = '42'*8
        preview = self.cli('rename', file, '--batch-id', batch)
        self.assertFalse(hasattr(self, 'submitted'))
        self.assertEqual(len(self.preview['items']), 5000)
        file.write_text(json.dumps(items[1:]))
        self.cli('rename', file, '--approve', preview['report'], code=2)
        self.assertFalse(hasattr(self, 'submitted'))
        file.write_text(json.dumps(items))
        self.cli('rename', file, '--approve', preview['report'])
        self.assertEqual(self.submitted, dict(batchId=batch, planId='plan', confirmationId='approve'))

    def test_records(self):
        self.cli('upload', self.source)
        self.assertEqual(self.cli('list')['count'], 1)
        self.assertTrue(self.cli('delete-record', self.r['id'])['result']['deleted'])
        self.assertTrue(self.source.exists())

    def test_paged(self):
        result = self.cli('find', '--keyword', 'test')
        self.assertEqual(result['count'], 2)
        self.assertEqual(result['notices'][0]['kind'], 'limit')

    def crash_job(self, point, *args):
        proc = self.start(*args, crash=point)
        out, err = proc.communicate(timeout=15)
        self.check_clean(out + err)
        self.assertEqual(proc.returncode, 91)
        return self.r['id']

    def test_review_h6_account(self):
        self.deny = True
        self.content_errors = ['account_changed']
        args = self.old_target()
        self.size = 4*MIB + 1
        result = self.cli(*args, '--workers', 1, code=1)
        row = json.loads(Path(result['report']).read_text('utf8'))
        self.assertEqual(row['error'], 'account_changed')
        self.assertIn('original', row['recovery'].lower())
        self.assertEqual(len(self.proxy_paths), 2)
        self.assertEqual(set(self.proxy_paths), {'/api/v1/downloads/' + self.r['id'] + '/content'})
        self.assertEqual(self.guard.read_bytes(), b'old')
        partial, = self.output.glob('*.partial')
        self.assertEqual(partial.stat().st_size, 4*MIB)
        self.cli('resume', self.r['id'])
        self.assertEqual(self.ranges, [0, 4*MIB])

    def test_review_h6_changed(self):
        self.deny = True
        self.content_errors = ['transfer_changed']
        self.cli('download', 'test', '--output', self.output, '--workers', 1)
        self.assertEqual(self.creates, 2)
        self.assertEqual(self.requests[1], {'replaces': self.created[0][1]})
        self.assertEqual(self.ranges.count(0), 2)
        self.assertFalse(list(self.output.glob('*.partial')))

    def test_replacement_crash(self):
        self.deny = True
        self.content_errors = ['transfer_changed']
        new = self.crash_job('before-replacement-map', 'download', 'test', '--output', self.output, '--workers', 1)
        old = self.created[0][1]
        self.assertEqual(self.cli('resume', old)['result']['jobId'], new)
        self.assertEqual(self.requests, [{'fid': 'test'}, {'replaces': old}, {'replaces': old}])
        self.assertEqual(len(self.created), 2)

    def test_review_h6_twice(self):
        self.deny = True
        self.content_errors = ['transfer_changed'] * 2
        result = self.cli('download', 'test', '--output', self.output, '--workers', 1, code=1)
        self.assertEqual(self.creates, 2)
        self.assertEqual(json.loads(Path(result['report']).read_text('utf8'))['error'], 'transfer_changed')
        self.assertFalse(list(self.output.iterdir()))

    def test_review_h6_no_validator(self):
        self.no_validator = self.deny = True
        job = self.crash_job('first-extent', 'download', 'test', '--output', self.output, '--workers', 1)
        self.cli('resume', job)
        self.assertEqual(self.creates, 1)
        self.assertEqual(self.ranges[:2], [0, 0])
        self.assertEqual(sorted(self.ranges[2:]), [4*MIB, 8*MIB])

    def test_review_m3_discarded(self):
        job = self.crash_job('after-pre_ok', 'upload', self.source)
        self.cli('resume', job)
        self.assertEqual(self.starts, 2)
        self.assertEqual(self.creates, 1)

    def test_review_m3_unknown(self):
        self.unknown = True
        job = self.crash_job('after-put', 'upload', self.source)
        self.assertEqual(self.cli('resume', job, code=1)['error'], 'inspect_destination')
        self.assertEqual(self.starts, 1)

    def test_review_m5_notice(self):
        self.notice = NOTICE
        self.instant = True
        for self.quota in (0, 32003, 32004):
            with self.subTest(quota=self.quota):
                result = self.cli('upload', self.source, code=int(bool(self.quota)))
                self.assertEqual(result.get('notices'), [NOTICE])
                row = json.loads(Path(result['report']).read_text('utf8'))
                self.assertEqual(row['notice'], NOTICE)
                if self.quota:
                    self.assertEqual(self.r['status'], 'failed')
                    self.assertEqual(result['upstreamCode'], self.quota)
                    self.assertEqual(row['upstreamCode'], self.quota)
                    self.assertEqual(row['upstreamMessage'], 'Limit reached')
                    self.assertEqual(result['errors'][0]['upstreamMessage'], 'Limit reached')

    def test_review_m9(self):
        self.pages = [[dict(fid='a|X', size=4)], [dict(fid='b|X', size=20),
                      dict(fid='c|Y', size=21), dict(fid='d|Z'), dict(fid='e|W', size=20)]]
        result = self.cli('find', '--keyword', 'invoice', '--min-bytes', '5', '--max-bytes', '20')
        self.assertEqual(result['count'], 2)
        self.assertEqual([v['fid'] for v in result['result']['file_list']], ['b|X', 'e|W'])
        self.assertEqual(result['result']['missingSize'], 1)
        self.assertTrue(all('minBytes' not in q and 'maxBytes' not in q for q in self.queries))

    def test_review_m10_and_l4_artifacts(self):
        self.pages = [[dict(fid='a', ancestors=ANCESTORS)], [dict(fid='b')]]
        task = self.work / 'organize-a1b2c3'
        task.mkdir()
        for option, value in [('--keyword', 'invoice'), ('--parent-fid', 'folder')]:
            with self.subTest(option=option):
                args = ['--task-dir', task] if option == '--parent-fid' else []
                result = self.cli('find', option, value, *args)
                report = Path(result['report'])
                if args:
                    self.assertEqual(report.parent, task/'browse')
                rows = [json.loads(line) for line in report.read_text('utf8').splitlines()]
                self.assertEqual(rows, self.pages[0] + self.pages[1])
        self.assertNotIn('a1b2c3', str(self.queries))

    def test_review_m14(self):
        self.notice = NOTICE
        result = self.cli('find', '--keyword', 'photos')
        self.assertEqual(result.get('notices'), [NOTICE])
        self.assertEqual(json.loads(Path(result['noticeReport']).read_text()), NOTICE)
        self.notice = dict(NOTICE, url='https://pan.quark.cn/member?source=drive&access%5Ftoken=bad')
        result = self.cli('find', '--keyword', 'photos')
        self.assertEqual(result['notices'], [dict(kind='membership', text='Review limits')])
        self.notice = dict(NOTICE, url='https://pan.quark.cn/member?authKey=bad')
        self.assertNotIn('url', self.cli('find', '--keyword', 'photos')['notices'][0])

    def test_review_m14_quiet(self):
        self.assertNotIn('notices', self.cli('find', '--keyword', 'photos', '--quiet'))
        self.assertTrue(all(q.get('quiet') == ['true'] for q in self.queries))

    def test_review_m15(self):
        self.source.write_bytes(bytes(11*MIB))
        job = self.crash_job('before-put', 'upload', self.source)
        attempt = self.r['attempt']
        moved = self.work/'moved'
        moved.mkdir()
        moved = self.source.rename(moved/self.source.name)
        other = self.work/'other.bin'
        other.write_bytes(b'1' * moved.stat().st_size)
        self.assertEqual(self.cli('resume', job, '--file', other, code=1)['error'], 'source_changed')
        self.assertEqual(self.resumes, 0)
        self.cli('resume', job, '--file', moved)
        self.assertEqual(self.starts, 1)
        self.assertEqual(self.r['attempt'], attempt)
        self.assertEqual(self.resumes, 1)
        self.assertEqual(json.loads((self.state/(job+'.json')).read_text())['path'], str(moved))

    def test_review_m15_no_digest(self):
        job = self.crash_job('after-created', 'upload', self.source)
        moved = self.source.rename(self.work/'moved')
        error = self.cli('resume', job, '--file', moved, code=1)
        self.assertIn('digest', error.get('recovery', '').lower())
        self.assertEqual(self.resumes, 0)

    def test_relocating_does_not_carry_over_overwrite(self):
        job = self.crash_job('first-extent', 'download', 'test', '--output', self.output, '--overwrite')
        other = self.work / 'new'
        other.mkdir()
        existing = other / '_CON .txt'
        existing.write_bytes(b'keep')
        result = self.cli('resume', job, '--output-dir', other)
        self.assertEqual(existing.read_bytes(), b'keep')
        self.assertEqual(Path(result['filePath']).stat().st_size, self.size)
        self.assertFalse(list(self.output.glob('*.partial')))

    def test_review_l3(self):
        job = self.crash_job('after-open', 'download', 'test', '--output', self.output)
        other = self.work/'different'
        result = self.cli('resume', '--record-id', job, '--output-dir', other)
        self.assertEqual(result['result']['filePath'], str(other.resolve()/'_CON .txt'))
        self.assertEqual(self.resumes, 1)
        self.assertTrue((other/'_CON .txt').exists())
        self.assertFalse(list(self.output.glob('*.partial')))

    def test_review_l4_items(self):
        file = self.work/'input.json'
        items = [dict(fid='a', old_name='one', new_name='two')]
        file.write_text(json.dumps(dict(schema_version=1, items=[dict(items[0], local=str(file))])))
        self.cli('rename', file)
        self.assertEqual(self.preview['items'], items)
        file.write_text(json.dumps(dict(schema_version=2, items=items)))
        self.cli('rename', file, code=2)

    def test_review_l4_typo(self):
        task = self.work / 'organize-a1b2c3'
        task.mkdir()
        typo = self.work / 'orgnaize-a1b2c3'
        result = self.cli('find', '--parent-fid', 'dir', '--task-dir', typo, code=2)
        self.assertEqual(result.get('suggestion'), str(task))
        self.assertEqual(self.queries, [])

    def test_review_l6(self):
        self.cli('list', '--direction', 'download', '--state', 'PaUsEd')
        self.assertEqual(self.queries[0]['state'], ['paused'])

    def test_tree(self):
        folder = self.work / 'tree'
        folder.mkdir()
        (folder / 'child').write_bytes(b'')
        try:
            (folder / 'cycle').symlink_to(folder, target_is_directory=True)
        except OSError:
            pass
        if (folder / 'cycle').is_symlink():
            self.assertEqual(self.cli('upload', folder, code=1)['error'], 'symlink')
            self.assertFalse(self.created)
            (folder / 'cycle').unlink()
        result = self.cli('upload', folder, str(folder / '*'))
        self.assertEqual(result['count'], 2)
        self.assertEqual(result['fileNames'], ['tree', 'child'])
        self.assertEqual(result['successCount'], 1)
        self.assertEqual(self.created[1][0]['parentId'], self.created[0][1])
        self.assertNotIn('parentFid', self.created[0][0])

    def test_names(self):
        for name in ['..', 'C:\\..\\LPT3 .x', '/tmp/aux.', 'prn:', '..\\nul', '//host/COM¹.txt',
                     '.', '\x00/CONOUT$', '大'*400, '...']:
            safe = name_for(name)
            self.assertFalse(re.search(r'[/\\:*?"<>|\x00]|[ .]$|^(LPT3 |aux|nul|COM¹|CONOUT\$)(\.|$)', safe))
            self.assertLessEqual(len(safe.encode('utf-16-le')) if os.name == 'nt' else len(safe.encode()), 510 if os.name == 'nt' else 255)
        self.expire = True
        self.cli('download', 'test', '--output', self.output)
        self.assertEqual(self.grants, 2)
        target = self.output / '_CON .txt'
        self.assertEqual(target.stat().st_size, self.size)
        target.write_text('keep')
        self.deny = True
        self.cli('download', 'test', '--output', self.output)
        self.assertTrue(self.proxy)
        self.assertEqual(target.read_text(), 'keep')
        self.whole = True
        self.cli('download', 'test', '--output', self.output, '--overwrite')
        self.assertEqual(target.stat().st_size, self.size)

    def test_size_change(self):
        self.resized = self.deny = True
        result = self.cli('download', 'test', '--output', self.output)
        self.assertEqual(len(self.created), 2)
        self.assertEqual((self.output / '_CON .txt').stat().st_size, 1000)
        self.assertIn('replaces', Path(result['report']).read_text())
        for id_ in [*self.keys, *(id_ for _, id_ in self.created)]:
            self.assertEqual(self.cli('resume', id_)['result']['jobId'], self.r['id'])
        self.assertEqual(self.creates, 2)

    def old_target(self):
        self.size = 3
        self.output.mkdir(exist_ok=True)
        self.guard = self.output / '_CON .txt'
        self.guard.write_bytes(b'old')
        return ('download', 'test', '--output', self.output, '--overwrite')

    def test_publication_races(self):
        for self.whole in (False, True):
            for self.cancel in ('first', 'last'):
                with self.subTest(whole=self.whole, cancel=self.cancel):
                    before = self.publishes
                    cancelled = self.cancel == 'first'
                    result = self.cli(*self.old_target(), code=int(cancelled))
                    self.assertEqual(self.publishes, before + 1)
                    self.assertLess(self.elapsed, 1)
                    self.assertEqual(self.progress, 0)
                    if cancelled:
                        self.assertEqual(result['cancelled'], 1)
                        self.assertEqual(self.cancel_result, (200, 'cancelled'))
                        self.assertEqual(self.guard.read_bytes(), b'old')
                        self.assertEqual(json.loads(Path(result['report']).read_text())['status'], 'cancelled')
                        partial, = self.output.glob('*.partial')
                        self.assertEqual(partial.read_bytes(), bytes(3))
                        partial.unlink()
                    else:
                        self.assertEqual(self.cancel_result, (409, 'transfer_finishing'))
                        self.assertEqual(self.guard.read_bytes(), bytes(3))
                        self.assertEqual(self.r['status'], 'completed')

    def test_publish_response(self):
        self.drop_publish = 1
        self.cli(*self.old_target(), code=1)
        self.assertEqual(self.publishes, 1)
        self.cli('resume', self.r['id'])
        self.assertEqual(self.publishes, 2)
        self.assertEqual(self.guard.read_bytes(), bytes(3))
        self.publish_code = 202
        self.cli(*self.old_target(), code=1)
        self.assertEqual(self.guard.read_bytes(), b'old')
        self.assertEqual(self.completions, 1)
        self.publish_code = 200
        self.cli('resume', self.r['id'])
        self.assertEqual(self.completions, 2)
        self.assertEqual(self.guard.read_bytes(), bytes(3))

    def test_lost_create(self):
        for args in (self.old_target(), ('upload', self.source)):
            self.drop_create = True
            self.cli(*args, code=1)
            self.assertEqual(self.creates, len(self.created) * 2 - 1)
            self.cli('resume', list(self.keys)[-1])
            self.assertIn(self.r['status'], ('success', 'completed'))
        self.assertEqual(len(self.created), 2)
        self.assertEqual(self.creates, 4)

    def stop_at(self, point):
        process = self.start(*self.old_target(), crash=point)
        out, err = process.communicate(timeout=15)
        self.check_clean(out + err)
        self.assertEqual(process.returncode, 91, point)
        return [event[k] for event in map(json.loads, err.splitlines())
                for k in ('pendingId', 'jobId') if k in event]

    def test_printed_ids(self):
        for point in ('before-map', 'after-map', 'before-created', 'after-created', 'printed', 'after-alias'):
            with self.subTest(point=point):
                printed = self.stop_at(point)
                self.assertTrue(printed)
                self.assertEqual(self.guard.read_bytes(), b'old')
                before = self.creates
                for id_ in reversed(printed):
                    self.assertEqual(self.cli('resume', id_)['result']['jobId'], self.r['id'])
                    self.assertEqual(self.guard.read_bytes(), bytes(3))
                # Only a crash before the first local mapping needs an exact
                # replay with the original key. The fake never creates twice.
                self.assertEqual(self.creates - before, int(point == 'before-map'))
                self.assertEqual(len(self.created), self.completions)

    def test_partial_identity(self):
        for point in ('after-reserved', 'before-open', 'after-open'):
            with self.subTest(point=point):
                ids = self.stop_at(point)
                journal = json.loads((self.state / (ids[-1] + '.json')).read_text())
                original = self.output / journal['partialName']
                if point == 'after-open':
                    original.rename(original.with_suffix('.old'))
                original.write_bytes(b'unverified')
                if point == 'after-open':
                    error = self.cli('resume', ids[-1], code=1)
                    self.assertEqual(error['error'], 'unsafe_path')
                    self.assertEqual(self.guard.read_bytes(), b'old')
                    self.assertEqual(original.read_bytes(), b'unverified')
                    original.unlink()
                    original.with_suffix('.old').rename(original)
                self.cli('resume', ids[0])
                self.assertEqual(self.guard.read_bytes(), bytes(3))
                if point != 'after-open':
                    self.assertEqual(original.read_bytes(), b'unverified')

    def publication_interruptions(self):
        points = ['last-byte', 'before-verified', 'after-verified', 'before-publishing',
                  'after-publishing', 'before-published', 'after-published', 'before-completed',
                  'after-completed']
        for index, point in enumerate(points):
            with self.subTest(point=point):
                ids = self.stop_at(point)
                replaced = index >= points.index('before-published')
                self.assertEqual(self.guard.read_bytes(), bytes(3) if replaced else b'old')
                previous = self.publishes
                before = self.creates
                self.cli('resume', ids[index % 2])
                self.assertEqual(self.publishes, previous + int(not replaced))
                self.assertEqual(self.creates, before)
                self.assertEqual(self.guard.read_bytes(), bytes(3))
                self.assertEqual(self.r['status'], 'completed')

    def test_ranged_interruptions(self):
        self.publication_interruptions()

    def test_whole_interruptions(self):
        self.whole = True
        self.publication_interruptions()

    def interrupt(self, *args):
        p = self.start(*args)
        for line in p.stderr:
            self.check_clean(line)
            if json.loads(line).get('bytes', 0) >= SIZE // 2:
                p.kill()
                break
        out, err = p.communicate(timeout=90)
        self.check_clean(out + err)
        self.assertNotEqual(p.returncode, 0)
        self.assertTrue(self.r and self.r['status'] != 'success')

    def test_sparse_upload(self):
        self.size = SIZE
        with self.source.open('wb') as f:
            if os.name == 'nt':
                import ctypes
                import msvcrt
                handle = ctypes.c_void_p(msvcrt.get_osfhandle(f.fileno()))
                count = ctypes.c_uint()
                self.assertTrue(ctypes.windll.kernel32.DeviceIoControl(
                    handle, 0x900c4, None, 0, None, 0, ctypes.byref(count), None))
            f.truncate(SIZE)
        self.interrupt('upload', self.source)
        self.assertGreater(len(self.done), 0)
        self.cli('resume', self.r['id'])
        self.assertEqual(self.r['status'], 'success')
        self.assertEqual(sorted(self.puts), list(range(1, (SIZE+PART-1)//PART+1)))
        self.assertEqual(self.digest, ZERO_SHA1)

    def test_sparse_download(self):
        self.size = SIZE
        self.interrupt('download', 'test', '--output', self.output)
        partial, = self.output.glob('*.partial')
        with partial.open('r+b') as f:
            f.write(b'corrupt')
        self.cli('resume', self.r['id'])
        target, = self.output.iterdir()
        self.assertEqual(target.stat().st_size, SIZE)
        self.assertEqual(self.ranges.count(0), 2)
        self.assertEqual(self.ranges.count(4 * MIB), 1)
        with target.open('rb') as f:
            h = hashlib.sha1()
            while block := f.read(MIB):
                h.update(block)
        self.assertEqual(h.hexdigest(), ZERO_SHA1)


class ParallelClients(unittest.TestSuite):
    """Each case owns a temporary root, both ephemeral ports and its client processes."""
    def run(self, result, debug=False):
        if debug or result.buffer:
            return super().run(result, debug)
        # Keep unittest reporting on the caller thread, including subtest tracebacks.
        class Events:
            failfast = result.failfast
            shouldStop = False

            def __init__(self):
                self.events = []

            def __getattr__(self, name):
                return lambda *args: self.events.append((name, args))

        def execute(test):
            events = Events()
            test.run(events)
            return events.events

        with ThreadPoolExecutor(max_workers=3) as pool:
            cases = sorted(self, key=lambda t: 'sparse' not in t.id())
            for events in pool.map(execute, cases):
                for name, args in events:
                    getattr(result, name)(*args)
        return result


def load_tests(loader, tests, pattern):
    return ParallelClients(loader.loadTestsFromTestCase(ClientTests))

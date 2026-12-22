"""Private configuration, atomic local files and origin-separated HTTP."""
import ctypes
import hashlib
import http.client
import json
import os
from pathlib import Path
import random
import re
import secrets
import stat
import tempfile
import time
import uuid
from contextlib import contextmanager
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit


# Human-readable recovery for local conditions that have no Quark response.
RECOVERY = {
    'missing_upload_path': ('No upload path supplied.', 'Pass a path or --file-path PATH.'),
    'no_matches': ('Upload path not found.', 'Check the path or wildcard and try again.'),
    'symlink': ('Upload path is a symbolic link.', 'Choose the real file or folder.'),
    'regular_files_only': ('Unsupported file type.', 'Choose a regular file or folder.'),
    'private_file': ('The upload includes private client state.', 'Select files outside the configuration and state folders.'),
    'missing_fid': ('No download file ID supplied.', 'Use find and pass --fid FILE_ID.'),
    'missing_record_id': ('No transfer ID supplied.', 'Run list and pass --record-id JOB_ID.'),
    'provide_file': ('Upload source unavailable.', 'Select the original file with --file-path PATH.'),
    'source_changed': ('The upload source changed.', 'Restore the matching file or start a new upload.'),
    'original_checkpoint_required': ('Transfer identity unavailable.', 'Restore the original checkpoint before resuming.'),
    'upload_io': ('Cannot read the upload source or save progress.', 'Check file access and free space, then resume.'),
    'download_io': ('Cannot save the download.', 'Check free space and permissions or use --output-dir DIR.'),
    'put_failed': ('Storage rejected the part.', 'Resume the job to check stored parts.'),
    'missing_etag': ('Storage did not acknowledge the part.', 'Resume to reconcile stored parts.'),
    'network': ('The connection was lost.', 'Check the job or destination before resuming.'),
    'inspect_destination': ('Upload outcome is unknown.', 'Look for the file in Quark before continuing.'),
    'truncated': ('The download ended early.', 'Keep the partial file and resume the job.'),
    'bad_range': ('The download range did not match.', 'Check the file version and resume.'),
    'range_failed': ('Storage refused a download range.', 'Resume to request fresh access.'),
    'bad_response': ('Invalid download response.', 'Check the remote file and resume.'),
    'job_mismatch': ('The checkpoint belongs to a different job.', 'Restore the matching service and state directory.'),
    'unsafe_path': ('The partial file changed identity.', 'Check the output directory before starting a new download.'),
    'destination_changed': ('The saved file changed.', 'Check the destination before downloading again.'),
    'not_found': ('The record was not found.', 'Check the ID and account with list.'),
}


class Error(Exception):
    def __init__(self, code, status=0, **details):
        self.code, self.status, self.details = code, status, details
        if code in RECOVERY:
            message, recovery = RECOVERY[code]
            details.setdefault('message', message)
            details.setdefault('recovery', recovery)


def require(condition, code='invalid_input'):
    if not condition:
        raise Error(code)


def win_private(path):
    # Accept only a user-owned file whose entire DACL grants access to that user.
    from ctypes import wintypes as w
    adv = ctypes.windll.advapi32
    kernel = ctypes.windll.kernel32
    ptr = ctypes.c_void_p
    token, length = w.HANDLE(), w.DWORD()
    require(adv.OpenProcessToken(w.HANDLE(-1), 8, ctypes.byref(token)), 'permissions')
    try:
        adv.GetTokenInformation(token, 1, None, 0, ctypes.byref(length))
        info = ctypes.create_string_buffer(length.value)
        require(adv.GetTokenInformation(token, 1, info, length, ctypes.byref(length)), 'permissions')
        user = ptr.from_buffer(info)
        owner, acl, sd = ptr(), ptr(), ptr()
        require(not adv.GetNamedSecurityInfoW(str(path), 1, 5, ctypes.byref(owner), None,
                                              ctypes.byref(acl), None, ctypes.byref(sd)), 'permissions')
        try:
            require(owner and acl and adv.EqualSid(owner, user), 'permissions')
            for i in range(ctypes.c_ushort.from_address(acl.value + 4).value):
                ace = ptr()
                require(adv.GetAce(acl, i, ctypes.byref(ace)), 'permissions')
                require(ctypes.c_byte.from_address(ace.value).value == 0 and
                        adv.EqualSid(ptr(ace.value + 8), user), 'permissions')
        finally:
            kernel.LocalFree(sd)
    finally:
        kernel.CloseHandle(token)


def win_protect(path):
    # Make the current user the owner and the only account with access.
    from ctypes import wintypes as w
    adv = ctypes.windll.advapi32
    kernel = ctypes.windll.kernel32
    ptr = ctypes.c_void_p
    token, length = w.HANDLE(), w.DWORD()
    require(adv.OpenProcessToken(w.HANDLE(-1), 8, ctypes.byref(token)), 'permissions')
    text, sd = ptr(), ptr()
    try:
        adv.GetTokenInformation(token, 1, None, 0, ctypes.byref(length))
        info = ctypes.create_string_buffer(length.value)
        require(adv.GetTokenInformation(token, 1, info, length, ctypes.byref(length)), 'permissions')
        require(adv.ConvertSidToStringSidW(ptr.from_buffer(info), ctypes.byref(text)), 'permissions')
        sid = ctypes.wstring_at(text)
        require(adv.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            w.LPCWSTR(f'O:{sid}D:P(A;;FA;;;{sid})'), 1, ctypes.byref(sd), None), 'permissions')
        # Owner, access list, and no inherited access.
        require(adv.SetFileSecurityW(w.LPCWSTR(str(path)), w.DWORD(0x80000005), sd), 'permissions')
    finally:
        kernel.LocalFree(sd)
        kernel.LocalFree(text)
        kernel.CloseHandle(token)


def config_path():
    return Path(os.getenv('QUARK_DRIVE_CONFIG', Path.home() / '.quark-drive/config.json'))


def paired_path():
    return config_path().with_name('connection.json')


def pair(url):
    """Keep a new secret on this machine and return the public code for it."""
    parsed = checked(url)
    require(parsed.path in ('', '/') and not parsed.query, 'origin')
    path = paired_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    token = 'qdm_' + secrets.token_urlsafe(32)
    # Protect the empty file before the secret goes in.
    fd, name = tempfile.mkstemp(dir=path.parent)
    os.close(fd)
    try:
        if os.name == 'nt':
            win_protect(name)
        with open(name, 'w', encoding='utf-8') as f:
            json.dump(dict(url=url.rstrip('/'), token=token, expires=time.time() + 30 * 86400), f)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)
    return hashlib.sha256(token.encode()).hexdigest()


def load(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode), 'permissions')
    if os.name == 'nt':
        win_private(path)
    else:
        require(info.st_uid == os.getuid() and not info.st_mode & 0o077, 'permissions')
    with path.open('r', encoding='utf-8') as f:
        require(os.path.samestat(info, os.fstat(f.fileno())), 'permissions')
        return json.load(f)


def config():
    url, token = os.getenv('QUARK_DRIVE_URL'), os.getenv('QUARK_DRIVE_TOKEN')
    if not (url or token):
        # A live pairing comes first. Otherwise use the saved personal token.
        for path in (paired_path(), config_path()):
            try:
                data = load(path)
            except FileNotFoundError:
                continue
            except PermissionError:
                # Agent sandboxes can run each session as a different system user.
                raise Error('permissions', recovery='Another system user saved this connection. Set QUARK_DRIVE_CONFIG to a new private folder, then run connect and pair again. 此连接由其他系统用户保存，请将 QUARK_DRIVE_CONFIG 指向新的私有目录，再重新配对。') from None
            if data.get('expires', time.time() + 1) > time.time():
                url, token = data['url'], data['token']
                break
    if not (url and token and re.fullmatch(r'[!-~]+', token)):
        raise Error('configure', recovery='Run connect --url SERVICE_URL, then pass its code to quark_transfers_change pair_script. 请运行 connect，再将代码填入 pair_script。')
    parsed = checked(url)
    require(parsed.path in ('', '/') and not parsed.query, 'origin')
    return url.rstrip('/'), token


def atomic(path, value):
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf8', dir=path.parent, delete=False) as f:
        try:
            json.dump(value, f, separators=(',', ':'))
            f.flush()
            os.fsync(f.fileno())
            f.close()
            os.replace(f.name, path)
        finally:
            f.close()
            Path(f.name).unlink(missing_ok=True)


def checked(url):
    u = urlsplit(url)
    require(u.hostname and u.username is None and not u.fragment and
            not re.search(r'[\s\\\x00-\x1f]', url) and
            (u.scheme == 'https' or (u.scheme == 'http' and u.hostname in
                                    ('127.0.0.1', 'localhost', '::1'))), 'unsafe_url')
    return u


def segment(value):
    require(isinstance(value, str) and value and value not in ('.', '..'))
    return quote(value, safe='')


def query(values):
    return urlencode({k: v if isinstance(v, str) else json.dumps(v, separators=(',', ':'))
                      for k, v in values.items() if v is not None})


NETWORK = (OSError, http.client.HTTPException)
SENSITIVE = re.compile(r'token|cookie|authorization|secret|grant|headers|signed.?url|passcode|password|sign.?key', re.I)
PRIVATE = re.compile(r'qdm_|bearer\s|x.pan.access.token|(?:auth_key|signature)=', re.I)
URL = re.compile(r'https?://[^\s<>"\]]+', re.I)
CREDENTIAL = re.compile(r'token|secret|signature|credential|password|passcode|cookie|session|'
                        r'auth(?:orization)?(?:$|[_-])|(?:^|api|auth|access|sign|[_-])key(?:id)?$|'
                        r'^(sig|expires|code|pwd|sign|policy)$|^x-(oss|amz)-', re.I)


def private_link(value):
    try:
        url = urlsplit(value)
        if url.username is not None:
            return True
        for fields in (url.query, url.fragment):
            for key, item in parse_qsl(fields.replace(';', '&'), keep_blank_values=True):
                if CREDENTIAL.search(unquote(key)) or PRIVATE.search(item):
                    return True
                if '://' in item and private_link(item):
                    return True
        return False
    except (ValueError, RecursionError):
        return True


def clean(value, token):
    if isinstance(value, dict):
        return {clean(k, token): clean(v, token) for k, v in value.items()
                if not SENSITIVE.search(k)}
    if isinstance(value, (list, tuple)):
        return [clean(v, token) for v in value]
    if isinstance(value, str):
        value = URL.sub(lambda m: '[redacted]' if private_link(m[0]) else m[0], value)
        if token in value or PRIVATE.search(value):
            return '[redacted]'
    return value


def backoff(i):
    time.sleep(2 ** i + random.random() * .5)


@contextmanager
def request(url, method, headers, body=None):
    u = checked(url)
    conn = (http.client.HTTPSConnection if u.scheme == 'https'
            else http.client.HTTPConnection)(u.hostname, u.port, timeout=60)
    try:
        conn.request(method, (u.path or '/') + ('?' + u.query if u.query else ''), body, headers)
        with conn.getresponse() as reply:
            yield reply
    finally:
        conn.close()


class Client:
    def __init__(self):
        self.origin, self.token = config()
        self.notices = []
        self.terminal = 0
        self.home = Path(os.getenv('QUARK_DRIVE_STATE', Path.home() / '.quark-drive/state'))
        self.home.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.home = self.home.resolve()

    def notice(self, envelope, terminal=False):
        if terminal:
            self.terminal += 1
            self.notices.clear()
        raw = envelope.get('notice')
        if not isinstance(raw, dict):
            return
        notice = clean({k: raw[k] for k in ('kind', 'text') if k in raw}, self.token)
        link = raw.get('url')
        if isinstance(link, str) and not private_link(link) and clean(link, self.token) == link:
            url = urlsplit(link)
            host = url.hostname or ''
            if url.scheme == 'https' and (host == 'quark.cn' or host.endswith('.quark.cn')):
                notice['url'] = link
                if notice.get('kind') == 'member_hint':
                    label = f'[去升级]({link})'
                    if label not in notice.get('text', ''):
                        notice['text'] = '\n\n'.join(filter(None, (notice.get('text'), label)))
        envelope['notice'] = notice
        self.notices.append(notice)

    def response_error(self, reply, terminal=False):
        try:
            err = json.loads(reply.read(65536))['error']
        except (ValueError, KeyError, TypeError):
            err = {}
        if not isinstance(err, dict):
            err = {}
        self.notice(err, terminal)
        if err.get('code') == 'account_changed':
            err.setdefault('recovery', 'Reconnect the original Quark account for this job. 请重新连接此任务原来的夸克账号。')
        if reply.status == 401:
            err['recovery'] = 'Run connect again and pass the new code to quark_transfers_change pair_script, or replace the personal token. 请重新运行 connect 并配对，或更换个人令牌。'
        if err.get('code') == 'storage_host_unapproved' and re.fullmatch(r'[a-z0-9.-]{1,253}', str(err.get('message'))):
            # The message is the bare host name. The owner needs it to review the address.
            err['recovery'] = f"Ask the owner to review {err['message']} under Advanced in the dashboard. 请让管理员在高级设置中核对此存储地址。"
        upstream = err.get('upstream') or {}
        if upstream.get('code') == 32003:
            err['recovery'] = 'Free up space or increase your storage. 请清理网盘或扩容。'
        elif upstream.get('code') == 32004:
            err['recovery'] = 'Choose a smaller file or increase the single-file limit. 请选择较小文件或提升单文件上限。'
        raise Error(err.get('code', 'http_error'), reply.status,
                    **{k: err[k] for k in ('notice', 'preview', 'recovery', 'requestId', 'existing', 'message', 'issues') if k in err},
                    upstreamCode=upstream.get('code'),
                    **({'upstreamMessage': upstream['message']} if upstream.get('message') else {}))

    def service(self, path, method='GET', headers=None, body=None):
        require(path.startswith('/') and not path.startswith('//'))
        return request(self.origin + path, method,
                       {**(headers or {}), 'Authorization': 'Bearer ' + self.token}, body)

    def direct(self, grant, method, headers, body=None):
        # http.client never follows redirects or consults proxy environment variables.
        require(self.token not in grant['url'] and self.token not in json.dumps(grant['headers']),
                'unsafe_grant')
        require(not any(k.lower() in ('host', 'transfer-encoding') for k in grant['headers']),
                'unsafe_grant')
        fields = {k.lower(): v for k, v in grant['headers'].items()}
        fields.update({k.lower(): v for k, v in headers.items()})
        return request(grant['url'], method, fields, body)

    def api(self, path, data=None, method=None, *, key=None, raw=None, length=None):
        method = method or ('GET' if data is None else 'POST')
        headers = {}
        body = None
        if method in ('GET', 'DELETE'):
            if data:
                path += '?' + query(data)
        elif raw is not None:
            body = raw
            headers.update({'Content-Length': str(length), 'Content-Type': 'application/octet-stream'})
        else:
            body = json.dumps(data or {}, separators=(',', ':')).encode()
            headers['Content-Type'] = 'application/json'
        if method != 'GET' and not path.endswith('/progress'):
            headers['Idempotency-Key'] = key or str(uuid.uuid4())
        upload = path.startswith('/uploads/') or path == '/uploads'
        for i in range(4):
            try:
                with self.service('/api/v1' + path, method, headers, body) as r:
                    if (r.status == 429 or method == 'GET' and r.status in (502, 503, 504)) and i < 3 and raw is None:
                        backoff(i)
                        continue
                    if not 200 <= r.status < 300:
                        self.response_error(r, upload)
                    if path.endswith('/publish'):
                        require(r.status == 200, 'publish_unconfirmed')
                    try:
                        result = json.load(r)
                    except (ValueError, UnicodeError):
                        if path.endswith('/publish') or path in ('/uploads', '/downloads'):
                            raise http.client.IncompleteRead(b'') from None
                        raise
                    data = result.get('data')
                    record = data.get('record', data) if isinstance(data, dict) else {}
                    terminal = (upload or path.endswith('/resume')) and isinstance(record, dict) and (
                        record.get('status') in ('success', 'failed') and not record.get('directory'))
                    self.notice(result, terminal)
                    return result
            except NETWORK:
                # The service replays a repeated Idempotency-Key, so a lost reply is safe to ask for again.
                if i == 3 or raw is not None:
                    raise Error('network') from None
                if path.endswith('/publish'):
                    # This conditional transition can be repeated even if the
                    # previous request committed but its result was lost.
                    headers['Idempotency-Key'] = str(uuid.uuid4())
                backoff(i)

    def pages(self, path, fields):
        seen = set()
        first_notice = len(self.notices)
        while True:
            result = self.api(path, fields, 'GET')
            if len(self.notices) > first_notice:
                self.notices[first_notice:] = [] if fields.get('quiet') else [self.notices[-1]]
            page = result['data']
            cursor = result.get('nextCursor')
            if path in ('/files', '/files/search'):
                if 'hasMore' not in page:
                    page['hasMore'] = bool(cursor)
                if page['hasMore'] and not cursor:
                    raise Error('missing_cursor', recovery='Repeat the query to obtain a complete report.')
            yield page
            if not cursor:
                break
            require(cursor not in seen, 'cursor_loop')
            seen.add(cursor)
            fields = dict(fields, cursor=cursor)
            time.sleep(result['data'].get('retryAfterMs', 0) / 1000)

    def call(self, op, fields, key=None):
        require(isinstance(fields, dict))
        fields = fields.copy()
        with self.service('/openapi.json') as reply:
            require(reply.status == 200, 'schema_unavailable')
            paths = json.load(reply)['paths']
        for path, methods in paths.items():
            for method, schema in methods.items():
                if not isinstance(schema, dict) or schema.get('operationId') != op:
                    continue
                require(path.startswith('/api/v1/'))
                path = re.sub(r'\{(\w+)\}', lambda m: segment(fields.pop(m[1])), path[7:])
                if method == 'put' or path.endswith('/content'):
                    raise Error('use_transfer_command')
                result = self.api(path, fields, method.upper(), key=key)
                if path.endswith(('/grant', '/parts', '/start')):
                    return {'data': {'redacted': True}}
                return result
        raise Error('unknown_operation')

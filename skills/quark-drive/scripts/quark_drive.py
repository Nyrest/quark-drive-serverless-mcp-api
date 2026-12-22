#!/usr/bin/env python3
"""Quark Drive REST client. See references/setup.md for credentials and exit codes."""
import argparse
import difflib
import fnmatch
import glob
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time
import uuid

from quark_http import (Client, Error, atomic, clean, config_path, pair, paired_path, require,
                        segment)
from quark_transfer import Job, outcome, state_path


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse normally echoes unrecognized options, which may contain credentials.
        raise Error('usage')


def arguments():
    if any(re.search(r'(?i)qdm_[a-z0-9_-]{43}|bearer\s|^--(?:access-)?token(?:=|$)', arg)
           for arg in sys.argv[1:]):
        raise Error('usage')
    parser = Parser(allow_abbrev=False, description='Quark Drive / 夸克网盘')
    commands = parser.add_subparsers(dest='cmd', required=True)
    commands.add_parser('status')
    commands.add_parser('connect').add_argument('--url', required=True)
    listing = commands.add_parser('list')
    listing.add_argument('--direction', choices=['upload', 'download'])
    listing.add_argument('--state', type=str.lower)
    commands.add_parser('delete-record').add_argument('job')
    up = commands.add_parser('upload')
    up.add_argument('paths', nargs='+')
    up.add_argument('--parent-fid')
    up.add_argument('--policy', choices=['ask', 'skip', 'keep_both'])
    down = commands.add_parser('download')
    down.add_argument('fids', nargs='+')
    resume = commands.add_parser('resume')
    resume.add_argument('job')
    resume.add_argument('--file')
    for p in (down, resume):
        p.add_argument('--output', default='downloads' if p is down else None)
        p.add_argument('--overwrite', action='store_true')
    for p in (up, down, resume):
        p.add_argument('--workers', type=int, choices=range(1, 9), default=4)
    find = commands.add_parser('find')
    find.add_argument('--keyword')
    find.add_argument('--parent-fid')
    find.add_argument('--search-type')
    find.add_argument('--min-bytes', type=int)
    find.add_argument('--max-bytes', type=int)
    find.add_argument('--quiet', action='store_true')
    find.add_argument('--task-dir', type=Path)
    rename = commands.add_parser('rename')
    rename.add_argument('items')
    rename.add_argument('--batch-id')
    rename.add_argument('--approve', metavar='PREVIEW_REPORT')
    call = commands.add_parser('call')
    call.add_argument('operation')
    call.add_argument('--input', metavar='JSON_FILE_OR_DASH')
    call.add_argument('--key')
    return parser.parse_args()


def read(path):
    data = sys.stdin.read() if path == '-' else Path(path).read_text('utf-8-sig')
    return json.loads(data)


def link(path):
    return path.is_symlink() or bool(getattr(path.lstat(), 'st_file_attributes', 0)
                                     & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def paths(pattern):
    # Walk ** ourselves. glob.glob(recursive=True) follows directory symlinks.
    path = Path(pattern).expanduser()
    def walk(root, parts):
        if link(root):
            return
        if not parts:
            yield root.absolute()
            return
        first, *rest = parts
        if first == '**':
            if rest:
                yield from walk(root, rest)
            for child in root.iterdir():
                if link(child) or child.name.startswith('.'):
                    continue
                if not rest:
                    yield child.absolute()
                if child.is_dir():
                    yield from walk(child, parts)
        elif glob.has_magic(first):
            for child in root.iterdir():
                if child.name.startswith('.') and not first.startswith('.'):
                    continue
                if fnmatch.fnmatch(child.name, first) and (not rest or child.is_dir()):
                    yield from walk(child, rest)
        else:
            child = root / first
            if child.exists() and (not rest or child.is_dir()):
                yield from walk(child, rest)

    yield from walk(Path(path.anchor or '.'), list(path.parts[bool(path.anchor):]))


def create(c, direction, fields, local=None, *, directory=None, overwrite=False,
           previous=None, expected_size=None):
    # Retain the key even if killed between the create request and its response.
    key = str(uuid.uuid4())
    pending = state_path(c, key)
    data = dict(key=key, origin=c.origin, create=direction, fields=fields, local=local)
    if directory is not None:
        data.update(directory=str(Path(directory).resolve()), overwrite=overwrite)
    if previous:
        data.update(replaces=previous.id, expectedSize=expected_size, expectedName=previous.r['name'])
    require(clean(data, c.token) == data, 'unsafe_state')
    atomic(pending, data)
    if previous:
        previous.save('replaced', replacement=key)
    print(json.dumps({'pendingId': key}), file=sys.stderr, flush=True)
    return replay(c, pending, data)


def replay(c, pending, data):
    require(data['origin'] == c.origin, 'job_mismatch')
    # Older replacement journals held only a FID. It is unsafe to replay
    # those after a switch, even when the name and size happen to match.
    if 'expectedSize' in data:
        require(data.get('replaces') and (data.get('jobId') or
                data.get('fields') == {'replaces': data['replaces']}), 'job_mismatch')
    record = None
    if not data.get('jobId'):
        try:
            record = c.api('/' + data['create'] + 's', data['fields'], key=data['key'])['data']['record']
            job_id = record['id']
        except Error as error:
            existing = error.details.get('existing')
            if (error.status != 409 or error.code != 'conflict' or not isinstance(existing, dict)
                    or existing.get('kind') != 'transfer'):
                raise
            job_id = existing['id']
        require(state_path(c, job_id) != pending, 'job_mismatch')
        # Replace the pending request with an alias before any other I/O,
        # including the GET needed for an already committed creation.
        data.pop('fields')
        data.update(jobId=job_id)
        atomic(pending, data)
    if record is None:
        record = c.api('/transfers/' + segment(data['jobId']))['data']
    require(record['id'] == data['jobId'] and record['direction'] == data['create'], 'job_mismatch')
    if 'expectedSize' in data:
        require(record.get('replaces') == data['replaces'], 'job_mismatch')
        require((data['expectedSize'] is None or record['size'] == data['expectedSize'])
                and record['name'] == data['expectedName'],
                'file_changed')
    job = None
    if not record['directory'] and record['status'] not in ('skipped', 'cancelled', 'completed', 'success'):
        if record['direction'] == 'upload':
            job = Job(c, record, data['local'])
        elif data.get('directory'):
            job = Job(c, record, directory=data['directory'], overwrite=data['overwrite'],
                      restarted='expectedSize' in data)
    # Keep both printed IDs usable even if the terminal output was lost.
    if job or record['directory'] or record['status'] in ('skipped', 'cancelled', 'completed', 'success'):
        atomic(pending, dict(origin=c.origin, jobId=record['id']))
    return record, job


def download(job, workers, resuming=False):
    try:
        return job.run_download(workers, resuming)
    except Error as error:
        if error.code not in ('size_changed', 'transfer_changed'):
            raise
        size = None
        if error.code == 'size_changed':
            try:
                with job.read_response({}, metadata=True) as response:
                    require(response.status == 200, 'size_changed')
                    size = int(response.getheader('Content-Length', '-1'))
                    require(size >= 0 and size != job.size, 'size_changed')
            except Error as metadata_error:
                if metadata_error.code != 'transfer_changed':
                    raise
        job.discard_changed()
        if job.s.get('restarted'):
            raise Error('transfer_changed', recovery='The file changed again. Check it before downloading again. 文件再次变化，请检查后再下载。')
    record, replacement = create(job.c, 'download', {'replaces': job.id}, directory=job.path.parent,
                                 overwrite=job.s['overwrite'], previous=job, expected_size=size)
    result = (download(replacement, workers) if replacement else
              dict(jobId=record['id'], status=record['status']))
    result['replaces'] = job.id
    return result


def transfer(c, args, emit):
    if args.cmd == 'download':
        for fid in dict.fromkeys(args.fids):
            try:
                r, job = create(c, 'download', {'fid': fid}, directory=args.output,
                                overwrite=args.overwrite)
                emit(download(job, args.workers) if job else dict(jobId=r['id'], status=r['status']))
            except Error as e:
                emit(dict(fid=fid, error=e.code, **e.details))
            except OSError:
                emit(dict(fid=fid, error='io'))
        return
    seen = set()
    def visit(path, parent=None):
        if link(path):
            return
        path = path.resolve()
        if path in seen:
            return
        seen.add(path)
        directory = path.is_dir()
        job_id = None
        try:
            require(directory or path.is_file(), 'regular_files_only')
            require(path != c.home and c.home not in path.parents and
                    path not in (config_path().resolve(), paired_path().resolve()),
                    'private_file')
            st = path.stat()
            fields = dict(name=path.name, size=0 if directory else st.st_size,
                          mtimeMs=st.st_mtime_ns // 1000000, directory=directory)
            if parent:
                fields['parentId'] = parent
            elif args.parent_fid:
                fields['parentFid'] = args.parent_fid
            if args.policy:
                fields['policy'] = args.policy
            r, job = create(c, 'upload', fields, str(path))
            job_id = r['id']
            if job:
                emit(job.run_upload(args.workers))
            else:
                emit(outcome(r))
                if directory and r['status'] == 'success':
                    for child in path.iterdir():
                        visit(child, job_id)
        except Error as e:
            emit(dict(name=path.name, jobId=job_id, error=e.code, **e.details))
        except OSError:
            emit(dict(name=path.name, jobId=job_id, error='io'))
    for pattern in args.paths:
        found = False
        for path in paths(pattern):
            found = True
            visit(path)
        if not found:
            emit(dict(error='no_matches'))


def resume(c, a):
    local = state_path(c, a.job)
    data = read(local) if local.exists() else {}
    job = None
    seen = set()
    while not data.get('create') and (data.get('jobId') or data.get('replacement')):
        require(local not in seen, 'job_mismatch')
        seen.add(local)
        require(data['origin'] == c.origin, 'job_mismatch')
        local = state_path(c, data.get('jobId') or data['replacement'])
        data = read(local) if local.exists() else {}
    if data.get('create'):
        r, job = replay(c, local, data)
    else:
        r = c.api('/transfers/' + local.stem)['data']
    if r['directory'] or r['status'] in ('success', 'skipped', 'cancelled', 'completed'):
        return outcome(r)
    if r['direction'] == 'upload':
        if not state_path(c, r['id']).exists():
            if not a.file or Path(a.file).name != r['name'] or r.get('attempt'):
                raise Error('original_checkpoint_required', recovery='Restore the original checkpoint with its digests. 请恢复包含文件摘要的原始断点。')
        if job and a.file:
            job.relink(a.file)
        return (job or Job(c, r, a.file)).run_upload(a.workers, True)
    if job and a.output is not None:
        job.check_directory(a.output)
    return download(job or Job(c, r, directory=a.output, overwrite=a.overwrite), a.workers, True)


def run(c, a, emit):
    if a.cmd == 'status':
        return c.api('/account/status')['data']
    if a.cmd == 'call':
        result = c.call(a.operation, read(a.input) if a.input else {}, a.key)
        emit(result)
        return result if len(json.dumps(result)) < 4096 else {}
    if a.cmd == 'rename':
        items = read(a.items)
        if isinstance(items, dict):
            version = items.get('schema_version')
            require(type(version) is int and version == 1)
            items = items.get('items')
        require(isinstance(items, list) and items)
        fields = ('fid', 'old_name', 'new_name')
        for item in items:
            require(isinstance(item, dict) and all(isinstance(item.get(k), str) and item[k] for k in fields))
        items = [{k: item[k] for k in fields} for item in items]
        if a.approve:
            preview = read(a.approve)
            require(items == preview['items'] and preview['origin'] == c.origin)
            p = preview['preview']
            require(not a.batch_id or a.batch_id == p['batchId'])
            op = 'rename.' + p['action']
            return c.call(op, dict(batchId=p['batchId'], planId=p['planId'],
                                   confirmationId=p['confirmation']['confirmationId']),
                          p['planId'])['data']
        data = c.api('/rename/preview', dict(items=items, batchId=a.batch_id or os.urandom(8).hex()))['data']
        emit(dict(origin=c.origin, preview=data, items=items))
        return {k: v for k, v in data.items() if k not in ('confirmation', 'planId')}
    if a.cmd == 'delete-record':
        return c.api('/transfers/' + segment(a.job), method='DELETE')['data']
    if a.cmd == 'resume':
        return resume(c, a)
    if a.cmd in ('upload', 'download'):
        transfer(c, a, emit)
        return {}
    if a.cmd == 'list':
        for page in c.pages('/transfers', dict(direction=a.direction, state=a.state)):
            for item in page['items']:
                emit(item)
        return {}
    fields = dict(parentFid=a.parent_fid, keyword=a.keyword, searchType=a.search_type)
    filtering = a.min_bytes is not None or a.max_bytes is not None
    require(a.keyword or (a.parent_fid and not (filtering or a.search_type or a.quiet)),
            'choose_folder_or_keyword')
    require(all(n is None or n >= 0 for n in (a.min_bytes, a.max_bytes)))
    require(a.min_bytes is None or a.max_bytes is None or a.min_bytes <= a.max_bytes)
    if a.quiet:
        fields['quiet'] = True
    missing = 0
    seen = set()
    for page in c.pages('/files/search' if a.keyword else '/files', fields):
        for row in page['files']:
            fid = row.get('fid')
            key = (('fingerprint', fid.rsplit('|', 1)[1]) if fid and '|' in fid and
                   not fid.endswith('|') else ('fid', fid))
            if fid and key in seen:
                continue
            if fid:
                seen.add(key)
            if filtering:
                size = row.get('size')
                if type(size) not in (int, float):
                    missing += 1
                    continue
                if ((a.min_bytes is not None and size < a.min_bytes)
                        or (a.max_bytes is not None and size > a.max_bytes)):
                    continue
            emit(row)
    return dict(missingSize=missing) if filtering else {}


def browse_directory(path):
    task = path.expanduser().absolute()
    if not task.is_dir():
        candidates = []
        if task.parent.is_dir():
            candidates = [p.name for p in task.parent.iterdir() if p.is_dir() and not link(p)]
        suffix = task.name.rpartition('-')[2]
        matches = [n for n in candidates if n.endswith('-' + suffix)]
        similar = difflib.get_close_matches(task.name, matches or candidates, n=1)
        details = dict(suggestion=str(task.parent / similar[0])) if similar else {}
        raise Error('task_directory_missing', recovery='Choose an existing task directory. 请选择已有的任务目录。', **details)
    folder = task / 'browse'
    folder.mkdir(mode=0o700, exist_ok=True)
    require(not link(folder), 'unsafe_path')
    return folder


def main():
    summary = {'count': 0, 'failed': 0, 'skipped': 0}
    client = None
    status = 0
    try:
        a = arguments()
        if a.cmd == 'connect':
            print(json.dumps(dict(code=pair(a.url), next='Pass this code to quark_transfers_change '
                                  'with action pair_script. It is not a secret.')))
            return 0
        client = Client()
        directory, prefix = client.home, a.cmd + '-'
        task = a.cmd == 'find' and a.task_dir is not None
        if task:
            require(a.keyword is None and a.parent_fid)
            directory = browse_directory(a.task_dir)
            prefix = time.strftime('browse-%Y%m%d-%H%M%S-')
        with tempfile.NamedTemporaryFile('w', dir=directory, encoding='utf8', delete=False,
                                         suffix='.jsonl', prefix=prefix) as report:
            last_notice = 0
            def emit(row):
                nonlocal last_notice
                if summary['count'] == 0:
                    summary['report'] = report.name
                if a.cmd in ('upload', 'download') and len(client.notices) > last_notice:
                    row['notice'] = client.notices[-1]
                    last_notice = len(client.notices)
                report.write(json.dumps(clean(row, client.token), ensure_ascii=False) + '\n')
                report.flush()
                summary['count'] += 1
                summary['failed'] += int('error' in row or row.get('status') == 'failed')
                if row.get('status') == 'cancelled':
                    summary['cancelled'] = summary.get('cancelled', 0) + 1
                if 'error' in row and summary['failed'] <= 5:
                    summary.setdefault('errors', []).append({k: row[k] for k in
                        ('error', 'upstreamCode', 'upstreamMessage', 'recovery', 'jobId') if k in row})
                summary['skipped'] += int(row.get('status') == 'skipped')
                # Keep the printed summary short. The report lists every file.
                if a.cmd == 'upload' and row.get('status') == 'success' and row.get('fid'):
                    files = summary.setdefault('files', [])
                    if len(files) < 20:
                        files.append({k: row[k] for k in ('name', 'fid')})
                if row.get('jobId'):
                    summary['lastJobId'] = row['jobId']
            summary['result'] = run(client, a, emit)
            if task:
                summary['report'] = report.name
        if summary['failed']:
            status = 1
    except KeyboardInterrupt:
        summary.update(error='interrupted')
        status = 130
    except Error as e:
        summary.update(error=e.code, **e.details)
        status = 2 if e.code in ('usage', 'configure', 'permissions', 'origin', 'unsafe_url', 'task_directory_missing',
                                  'invalid_input') else 1
    except (ValueError, KeyError, TypeError):
        summary.update(error='invalid_input_or_response')
        status = 2
    except Exception:
        summary.update(error='io_or_protocol')
        status = 1
    if 'report' in locals() and 'report' not in summary:
        Path(report.name).unlink(missing_ok=True)
    if client:
        if client.notices:
            summary['notices'] = client.notices
            try:
                with tempfile.NamedTemporaryFile('w', dir=client.home, encoding='utf8', delete=False,
                                                 prefix='notices-', suffix='.jsonl') as notices:
                    for notice in client.notices:
                        notices.write(json.dumps(notice, ensure_ascii=False) + '\n')
                    summary['noticeReport'] = notices.name
            except OSError:
                summary['noticeReportError'] = 'io'
                status = 1
        summary = clean(summary, client.token)
    print(json.dumps(summary, separators=(',', ':')))
    return status


if __name__ == '__main__':
    sys.exit(main())

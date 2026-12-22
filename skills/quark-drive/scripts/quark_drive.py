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
from quark_plan import check_plan, rename_errors
from quark_agent import detect_agent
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
    delete = commands.add_parser('delete-record')
    up = commands.add_parser('upload')
    up.add_argument('paths', nargs='*')
    up.add_argument('--file-path', action='append', default=[])
    up.add_argument('--parent-fid')
    up.add_argument('--policy', choices=['ask', 'skip', 'keep_both'])
    down = commands.add_parser('download')
    down.add_argument('fids', nargs='*')
    down.add_argument('--fid', action='append', default=[])
    resume = commands.add_parser('resume')
    for p in (resume, delete):
        p.add_argument('job', nargs='?')
        p.add_argument('--record-id')
    resume.add_argument('--file', '--file-path')
    for p in (down, resume):
        p.add_argument('--output', '--output-dir', default='downloads' if p is down else None)
        p.add_argument('--overwrite', action='store_true')
    for p in (up, down, resume):
        p.add_argument('--workers', type=int, choices=range(1, 9), default=4)
    commands.add_parser('init').add_argument('--base-dir', type=Path, default=Path.cwd())
    check = commands.add_parser('check')
    check.add_argument('--proposal', '--proposal-file', action='append', required=True)
    check.add_argument('--task-dir', type=Path)
    find = commands.add_parser('find')
    find.add_argument('--page-size', type=int, choices=range(1, 101))
    mode = find.add_mutually_exclusive_group()
    mode.add_argument('--all', action='store_true')
    mode.add_argument('--single-page', action='store_true')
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
    a = parser.parse_args()
    if a.cmd in ('resume', 'delete-record'):
        require(not (a.job and a.record_id and a.job != a.record_id))
        a.job = a.job or a.record_id
        require(a.job, 'missing_record_id')
    if a.cmd == 'upload':
        a.paths.extend(a.file_path)
        require(a.paths, 'missing_upload_path')
    if a.cmd == 'download':
        a.fids.extend(a.fid)
        require(a.fids and all(a.fids), 'missing_fid')
    return a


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
            raise Error('symlink', path=str(root))
        if not parts:
            yield root.absolute()
            return
        first, *rest = parts
        if first == '**':
            if rest:
                yield from walk(root, rest)
            for child in root.iterdir():
                if child.name.startswith('.'):
                    continue
                if link(child):
                    raise Error('symlink', path=str(child))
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
            if (child.exists() or child.is_symlink()) and (not rest or child.is_dir()):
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


def upload_paths(c, patterns):
    # Snapshot the tree before creating a remote folder or file.
    entries = {}
    c.inputs = {}
    def inspect(path, parent):
        if link(path):
            raise Error('symlink', path=str(path))
        path = path.resolve()
        if path in entries:
            return
        if path == c.home or c.home in path.parents or path in (config_path().resolve(), paired_path().resolve()):
            raise Error('private_file', path=str(path))
        if not (path.is_dir() or path.is_file()):
            raise Error('regular_files_only', path=str(path))
        entries[path] = (parent, path.is_dir(), path.stat())
        if path.is_dir():
            for child in path.iterdir():
                inspect(child, path)
    for pattern in patterns:
        try:
            matches = list(paths(pattern)) if pattern else []
        except OSError:
            raise Error('upload_io', path=pattern) from None
        if not matches:
            raise Error('no_matches', path=pattern)
        for path in matches:
            try:
                inspect(path, None)
            except OSError as exc:
                raise Error('upload_io', path=exc.filename or str(path)) from None
            _, directory, st = entries[path.resolve()]
            c.inputs[path.resolve()] = 0 if directory else st.st_size
    return entries


def transfer(c, args, emit):
    agent = detect_agent()
    if args.cmd == 'download':
        for fid in dict.fromkeys(args.fids):
            r = None
            try:
                r, job = create(c, 'download', dict(fid=fid, **({'agentId': agent} if agent else {})), directory=args.output,
                                overwrite=args.overwrite)
                emit(download(job, args.workers) if job else outcome(r))
            except Error as e:
                emit(dict(outcome(r) if r else {}, fid=fid, error=e.code, **e.details))
            except OSError:
                emit(dict(outcome(r) if r else {}, fid=fid, error='download_io', **Error('download_io').details))
        return
    entries = upload_paths(c, args.paths)
    parents = {}
    c.batch = dict(done=0, total=sum(st.st_size for _, directory, st in entries.values() if not directory))
    for path, (folder, directory, st) in entries.items():
        parent = parents.get(folder)
        size = 0 if directory else st.st_size
        base = dict(name=path.name, size=size, directory=directory)
        if folder and not parent:
            emit(dict(base, status='skipped'))
            continue
        job_id = None
        try:
            fields = dict(base, mtimeMs=st.st_mtime_ns // 1000000)
            if agent and not directory:
                fields['agentId'] = agent
            if parent:
                fields['parentId'] = parent
            elif args.parent_fid:
                fields['parentFid'] = args.parent_fid
            if args.policy:
                fields['policy'] = args.policy
            r, job = create(c, 'upload', fields, str(path))
            job_id = r['id']
            row = job.run_upload(args.workers) if job else outcome(r)
            if path in c.inputs:
                row['inputName'] = path.name
            emit(row)
            if directory and r['status'] == 'success':
                parents[path] = job_id
        except Error as e:
            emit(dict(base, jobId=job_id, error=e.code, **e.details))
        except OSError:
            emit(dict(base, jobId=job_id, error='upload_io', **Error('upload_io').details))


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
        row = outcome(r)
        if r['direction'] == 'download' and data.get('path'):
            row.update(path=data['path'], filePath=data['path'])
        return row
    if r['direction'] == 'upload':
        if not state_path(c, r['id']).exists():
            require(a.file, 'provide_file')
            require(Path(a.file).name == r.get('sourceName', r['name']), 'source_changed')
            if r.get('attempt'):
                require(r.get('mtimeMs') is not None, 'original_checkpoint_required')
        if job and a.file:
            job.relink(a.file)
        return (job or Job(c, r, a.file)).run_upload(a.workers, True)
    if job and a.output is not None:
        job.check_directory(a.output, a.overwrite)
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
        errors = rename_errors(items, a.batch_id)
        if errors:
            result = dict(result_status='NEEDS_REWORK', error_count=len(errors), errors=errors)
            emit(result)
            return dict(result, errors=errors[:20])
        fields = ('fid', 'old_name', 'new_name', 'parent_fid', 'skip')
        items = [{k: item[k] for k in fields if k in item} for item in items]
        if a.approve:
            preview = read(a.approve)
            require(items == preview['items'] and preview['origin'] == c.origin)
            p = preview['preview']
            require(a.batch_id is None or a.batch_id.lower() == p['batchId'].lower())
            op = 'rename.' + p['action']
            return c.call(op, dict(batchId=p['batchId'], planId=p['planId'],
                                   confirmationId=p['confirmation']['confirmationId']),
                          p['planId'])['data']
        data = c.api('/rename/preview', dict(items=items, batchId=os.urandom(8).hex() if a.batch_id is None else a.batch_id.lower()))['data']
        if data.get('result_status') == 'NEEDS_REWORK':
            emit(data)
            return dict(data, errors=data['errors'][:20])
        emit(dict(origin=c.origin, preview=data, items=items))
        return {k: v for k, v in data.items() if k not in ('confirmation', 'planId')}
    if a.cmd == 'delete-record':
        local = state_path(c, a.job)
        result = c.api('/transfers/' + segment(a.job), method='DELETE')['data']
        if result.get('deleted'):
            result.setdefault('recordId', a.job)
            for path in c.home.glob('????????-????-????-????-????????????.json'):
                if link(path):
                    continue
                try:
                    journal = read(path)
                except (ValueError, OSError):
                    continue
                if (isinstance(journal, dict) and journal.get('origin') == c.origin and
                        (path == local or journal.get('jobId') == a.job)):
                    path.unlink()
        return result
    if a.cmd == 'resume':
        return resume(c, a)
    if a.cmd in ('upload', 'download'):
        transfer(c, a, emit)
        return {}
    if a.cmd == 'list':
        total = 0
        for page in c.pages('/transfers', dict(direction=a.direction, state=a.state)):
            total = page.get('totalCount', total + len(page['items']))
            for item in page['items']:
                emit(dict(item, recordId=item.get('id')))
        return dict(totalCount=total)
    fields = dict(parentFid=a.parent_fid, keyword=a.keyword, searchType=a.search_type)
    if not a.keyword:
        fields['parentFid'] = a.parent_fid or '0'
    if a.page_size:
        fields['size' if a.keyword else 'pageSize'] = a.page_size
    require(not (a.keyword and a.single_page))
    if a.all:
        fields['all'] = True
    filtering = a.min_bytes is not None or a.max_bytes is not None
    require(a.keyword or not (filtering or a.search_type or a.quiet),
            'choose_folder_or_keyword')
    require(all(n is None or n >= 0 for n in (a.min_bytes, a.max_bytes)))
    require(a.min_bytes is None or a.max_bytes is None or a.min_bytes <= a.max_bytes)
    if a.quiet:
        fields['quiet'] = True
    missing = count = 0
    result = dict(file_list=[])
    seen = set()
    for page in c.pages('/files/search' if a.keyword else '/files', fields):
        for name in ('total', 'checkAllLink', 'browse_hint', 'check_all_link'):
            if name in page:
                result[name] = page[name]
        if 'checkAllLink' in result:
            result['check_all_link'] = result['checkAllLink']
        for row in page['files']:
            fid = row.get('fid')
            if fid and fid in seen:
                continue
            if fid:
                seen.add(fid)
            if filtering:
                size = row.get('size')
                if type(size) not in (int, float):
                    missing += 1
                    continue
                if ((a.min_bytes is not None and size < a.min_bytes)
                        or (a.max_bytes is not None and size > a.max_bytes)):
                    continue
            emit(row)
            count += 1
            if len(result['file_list']) < 5:
                result['file_list'].append(row)
        if a.single_page:
            break
    result.setdefault('total', count)
    result.update(count=count, hasMore=page.get('hasMore', False))
    if not a.keyword:
        result.update(parent_fid=fields['parentFid'])
    if filtering:
        result.update(missingSize=missing)
    return result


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


def failed(row):
    if isinstance(row, list):
        return any(failed(item) for item in row)
    if not isinstance(row, dict):
        return False
    bad = ('failed', 'unknown', 'timeout', 'needs_correction', 'outcome_unknown', 'needs_rework', 'partial_failure')
    return bool(row.get('outcome') == 'paused' or row.get('valid') is False or row.get('error') or row.get('errors')
                or row.get('failedCount') or row.get('fail_count') or row.get('failedResults')
                or row.get('error_count') or row.get('errorCount') or row.get('code') == 'PROPOSAL_INVALID'
                or any(str(row.get(k, '')).lower() in bad for k in ('status', 'outcome', 'result_status'))
                or any(failed(row.get(k)) for k in ('data', 'result', 'results', 'candidates', 'proposals', 'task')))


def aggregate(summary, row):
    if row.get('directory') and not failed(row):
        return
    summary['fileCount'] += 1
    summary['totalSize'] += row.get('size', 0)
    name = row.get('name') or row.get('fileName') or row.get('fid')
    if name and len(summary['fileNames']) < 20:
        summary['fileNames'].append(name)
    if failed(row):
        summary['failedCount'] += 1
        if row.get('upstreamCode') is not None and 'upstreamCode' not in summary:
            summary.update({k: row[k] for k in ('upstreamCode', 'upstreamMessage', 'recovery') if k in row})
    elif row.get('status') in ('success', 'completed'):
        summary['successCount'] += 1
        if row.get('fid') and len(summary['fids']) < 20:
            summary['fids'].append(row['fid'])
        if row.get('instant'):
            summary['instantUploadCount'] += 1
            summary['instantUpload'] = True
        if summary['successCount'] == 1:
            summary['fullPath'] = row.get('fullPath') or row.get('filePath', '')
            for key in ('fileName', 'filePath', 'recordId'):
                if key in row:
                    summary[key] = row[key]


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
        if a.cmd == 'init':
            base = a.base_dir.expanduser().resolve()
            base.mkdir(parents=True, exist_ok=True)
            print(json.dumps(dict(result=dict(task_dir=tempfile.mkdtemp(prefix='organize-', dir=base)))))
            return 0
        if a.cmd == 'check':
            results = []
            for index, file in enumerate(a.proposal):
                path = Path(file)
                if a.task_dir and not path.is_absolute() and not path.exists():
                    path = a.task_dir / path
                try:
                    errors = check_plan(read(str(path)))
                except (ValueError, OSError):
                    errors = [dict(field='proposal', code='INVALID_PROPOSAL_FILE')]
                results.append(dict(index=index, valid=not errors, errors=errors, error_count=len(errors)))
            count = sum(bool(item['errors']) for item in results)
            directory = (a.task_dir or Path.cwd()).resolve()
            with tempfile.NamedTemporaryFile('w', dir=directory, encoding='utf8', delete=False,
                                             suffix='.jsonl', prefix='check-') as report:
                for item in results:
                    report.write(json.dumps(item) + '\n')
            preview = [dict(item, errors=item['errors'][:20]) for item in results[:20]]
            print(json.dumps(dict(result=dict(results=preview, proposal_count=len(results)),
                                  report=report.name, failed=count)))
            return int(bool(count))
        client = Client()
        transferring = a.cmd in ('upload', 'download', 'resume')
        if transferring:
            summary.update(fileNames=[], fids=[], fileCount=0, totalSize=0, successCount=0,
                           failedCount=0, instantUpload=False, instantUploadCount=0, fullPath='')
        directory, prefix = client.home, a.cmd + '-'
        task = a.cmd == 'find' and a.task_dir is not None
        if task:
            require(a.keyword is None)
            directory = browse_directory(a.task_dir)
            prefix = time.strftime('browse-%Y%m%d-%H%M%S-')
        with tempfile.NamedTemporaryFile('w', dir=directory, encoding='utf8', delete=False,
                                         suffix='.tmp' if a.cmd == 'find' else '.jsonl', prefix=prefix) as report:
            def redact(row):
                safe = clean(row, client.token)
                if a.cmd == 'call' and a.operation == 'share.create':
                    data = row.get('data', {})
                    code = data.get('passcode') if isinstance(data, dict) else None
                    if data and code and isinstance(code, str) and data.get('url') and not failed(row):
                        safe['data']['passcode'] = clean(code, client.token)
                return safe

            last_notice = 0
            def emit(row):
                nonlocal last_notice
                if summary['count'] == 0 and a.cmd != 'find':
                    summary['report'] = report.name
                if transferring:
                    aggregate(summary, row)
                if transferring and client.notices and client.terminal > last_notice:
                    row['notice'] = client.notices[-1]
                    last_notice = client.terminal
                report.write(json.dumps(redact(row), ensure_ascii=False) + '\n')
                report.flush()
                summary['count'] += 1
                if a.cmd in ('call', 'rename', 'upload', 'download'):
                    summary['failed'] += int(failed(row))
                if row.get('status') == 'cancelled':
                    summary['cancelled'] = summary.get('cancelled', 0) + 1
                if 'error' in row and summary['failed'] <= 5:
                    summary.setdefault('errors', []).append({k: row[k] for k in
                        ('error', 'message', 'upstreamCode', 'upstreamMessage', 'recovery', 'jobId', 'path') if k in row})
                summary['skipped'] += int(row.get('status') == 'skipped')
                # Keep the printed summary short. The report lists every file.
                if a.cmd == 'upload' and not row.get('directory') and row.get('status') == 'success' and row.get('fid'):
                    files = summary.setdefault('files', [])
                    if len(files) < 20:
                        files.append({k: row[k] for k in ('name', 'fid')})
                if row.get('jobId'):
                    summary['lastJobId'] = row['jobId']
            summary['result'] = run(client, a, emit)
            if a.cmd == 'resume':
                aggregate(summary, summary['result'])
            if a.cmd in ('call', 'rename', 'resume') and failed(summary['result']):
                summary['failed'] = max(1, summary['failed'])
        if a.cmd == 'find':
            final = Path(report.name).with_suffix('.jsonl')
            os.replace(report.name, final)
            summary['report'] = str(final)
            summary['result']['file_path'] = str(final)
        if summary['failed']:
            status = 1
    except KeyboardInterrupt:
        summary.update(error='interrupted')
        status = 130
    except Error as e:
        summary.update(error=e.code, **e.details)
        if client and a.cmd == 'resume':
            summary.update(failed=1, failedCount=1, recordId=a.job)
        status = 2 if e.code in ('usage', 'missing_record_id', 'missing_upload_path', 'missing_fid', 'configure', 'permissions', 'origin', 'unsafe_url', 'task_directory_missing',
                                  'invalid_input') else 1
    except (ValueError, KeyError, TypeError):
        summary.update(error='invalid_input_or_response')
        status = 2
    except OSError as exc:
        command = getattr(locals().get('a'), 'cmd', 'client')
        summary.update(error=command + '_io', message=exc.strerror or 'Local file operation failed.',
                       recovery='Check the path, available space and permissions before continuing.')
        status = 1
    except Exception:
        summary.update(error='io_or_protocol')
        status = 1
    if 'report' in locals() and 'report' not in summary:
        Path(report.name).unlink(missing_ok=True)
    if client:
        if a.cmd == 'upload' and getattr(client, 'inputs', None):
            summary.update(fileNames=[p.name for p in list(client.inputs)[:20]],
                           fileCount=len(client.inputs), totalSize=sum(client.inputs.values()))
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
        raw = summary.get('result')
        summary = clean(summary, client.token)
        if raw and a.cmd == 'call' and a.operation == 'share.create':
            summary['result'] = redact(raw)
    print(json.dumps(summary, separators=(',', ':')))
    return status


if __name__ == '__main__':
    sys.exit(main())

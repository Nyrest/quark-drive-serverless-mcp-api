"""Offline proposal and rename checks. Never authorize an operation here."""
import re


def fingerprint(fid):
    return ('fingerprint', fid.rpartition('|')[2]) if '|' in fid and not fid.endswith('|') else ('fid', fid)


def rename_errors(items, batch):
    errors = []
    if batch is not None and not re.fullmatch('[0-9a-fA-F]{16}', batch):
        errors.append(dict(field='batch_id', reason='INVALID_BATCH_ID'))
    if not isinstance(items, list) or not items:
        return errors + [dict(field='items', reason='EMPTY_ITEMS' if items == [] else 'INVALID_FIELD_TYPE')]
    seen, exact = {}, {}
    for i, row in enumerate(items):
        def issue(field, reason, **extra):
            errors.append(dict(item_index=i, field=field, reason=reason, **extra))
        if not isinstance(row, dict):
            issue('item', 'INVALID_FIELD_TYPE')
            continue
        for field in ('fid', 'old_name', 'new_name', 'parent_fid'):
            if field == 'parent_fid' and field not in row:
                continue
            if field not in row or row[field] == '':
                issue(field, 'MISSING_FIELD')
            elif not isinstance(row[field], str):
                issue(field, 'INVALID_FIELD_TYPE')
            elif field == 'new_name' and len(row[field].encode('utf-16-le')) > 510:
                issue(field, 'FILE_NAME_TOO_LONG')
        if 'skip' in row and type(row['skip']) is not bool:
            issue('skip', 'INVALID_FIELD_TYPE')
        fid = row.get('fid')
        if isinstance(fid, str) and fid:
            key = fingerprint(fid)
            if key in seen:
                issue('fid', 'DUPLICATE_FID' if fid in exact else 'DUPLICATE_FILE_FINGERPRINT',
                      first_index=exact.get(fid, seen[key]))
            seen.setdefault(key, i)
            exact.setdefault(fid, i)
    return errors


def check_plan(plan):
    errors = []

    def fail(field, code='INVALID_FIELD'):
        errors.append(dict(field=field, code=code))

    def rows(obj, key, prefix='', required=True):
        entries = obj.get(key, None if required else [])
        if not isinstance(entries, list) or key == 'items' and not entries:
            fail(prefix + key)
            return
        for i, row in enumerate(entries):
            at = f'{prefix}{key}.{i}.'
            if isinstance(row, dict):
                yield at, row
            else:
                fail(at[:-1])

    def text(row, key, at):
        value = row.get(key)
        if isinstance(value, str) and value:
            return value
        fail(at + key)
        return ''

    if not isinstance(plan, dict):
        return [dict(field='proposal', code='INVALID_TYPE')]
    if plan.get('version') != 4:
        fail('version')
    for key in ('target_path', 'target_root'):
        if key in plan:
            text(plan, key, '')
    for at, scope in rows(plan, 'source_scope', required=False):
        text(scope, 'fid', at)
        text(scope, 'path', at)
    for at, item in rows(plan, 'unplanned', required=False):
        text(item, 'name', at)
        if 'fid' in item:
            text(item, 'fid', at)
        if item.get('reason') not in ('missing_parent_fid', 'search_hit_uncertain',
                                      'status_abnormal', 'out_of_scope_limit', 'other'):
            fail(at + 'reason')
    folders = list(rows(plan, 'new_folders'))
    ids = {f['plan_id'] for _, f in folders if isinstance(f.get('plan_id'), str)}
    if bool(plan.get('target_path')) != bool(plan.get('target_root')):
        fail('target_root' if plan.get('target_path') else 'target_path', 'REQUIRED')
    if isinstance(plan.get('target_root'), str) and plan['target_root'] in ids:
        fail('target_root', 'PLAN_ID_AS_FID')
    paths, names, seen, files = set(), set(), set(), set()

    def existing(row, key, at):
        fid = text(row, key, at)
        if fid in ids:
            fail(at + key, 'PLAN_ID_AS_FID')
        return fingerprint(fid)

    destinations = {}
    for at, folder in folders:
        pid = text(folder, 'plan_id', at)
        if pid in seen:
            fail(at + 'plan_id', 'DUPLICATE_ID')
        seen.add(pid)
        parent = existing(folder, 'parent_fid', at)
        path = text(folder, 'path', at)
        if (parent, path) in paths:
            fail(at + 'path', 'DUPLICATE_PATH')
        paths.add((parent, path))
        destinations[pid] = (parent, path)
        parts = path.split('/')
        if '.' in parts or '..' in parts:
            fail(at + 'path', 'RELATIVE_SEGMENT')
        for i, part in enumerate(parts):
            names.add(((parent, '/'.join(parts[:i])), part))
    for at, op in rows(plan, 'operations'):
        if op.get('op') != 'move':
            fail(at + 'op')
        target = text(op, 'to', at)
        if target.startswith('s_') and target not in ids:
            fail(at + 'to', 'UNKNOWN_PLAN_ID')
        dest = destinations.get(target, (fingerprint(target), ''))
        for loc, item in rows(op, 'items', at):
            fid = existing(item, 'fid', loc)
            existing(item, 'parent_fid', loc)
            if fid in files:
                fail(loc + 'fid', 'DUPLICATE_FILE')
            files.add(fid)
            name = text(item, 'origin_name', loc)
            field = 'origin_name'
            new = item.get('new_name', '')
            if not isinstance(new, str):
                fail(loc + 'new_name')
            elif new.strip():
                name, field = new, 'new_name'
            for k in ('origin_name', 'new_name'):
                value = item.get(k)
                if isinstance(value, str) and (k == 'origin_name' or value.strip()):
                    if len(value.encode('utf-16-le')) > 510 or re.search(r'[\\:<>|*?,/%]', value):
                        fail(loc + k, 'INVALID_NAME')
            if (dest, name) in names:
                fail(loc + field, 'DUPLICATE_NAME')
            names.add((dest, name))
    return errors

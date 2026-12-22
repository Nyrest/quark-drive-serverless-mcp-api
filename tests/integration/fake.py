import base64
import ctypes
import ctypes.util
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
import threading
import traceback
import uuid
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qsl, unquote

MiB = 1 << 20
app = json.loads(re.search(r'= (\{.*\}) as const',Path('src/server/quark/bundled.server.ts').read_text())[1])


class Fake(ThreadingHTTPServer):
    def __init__(self,tmp):
        super().__init__(('127.0.0.1',0), Handler)
        self.tmp = tmp
        self.uid = '1001'
        self.connected = False
        self.errors = []
        self.calls = Counter()
        self.requests = set()
        self.files = {}
        self.tasks = {}
        self.cuts = {}
        self.access = uuid.uuid4().hex
        threading.Thread(target=self.serve_forever,daemon=True).start()

    def handle_error(self,*args):
        error = sys.exc_info()[1]
        if isinstance(error, ConnectionError):
            return
        self.errors.append(error)
        print('fixture rejected',type(error).__name__,[(f.name,f.lineno) for f in traceback.extract_tb(error.__traceback__)[-3:]],flush=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def reply(self, status, body=b'', **headers):
        self.send_response(status)
        for k,v in headers.items():
            self.send_header(k,str(v))
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def ok(self,data,**extra):
        self.reply(200,json.dumps(dict(status=0,data=data,**extra)).encode(),**{'Content-Type':'application/json'})

    def do_GET(self):
        s,h = self.server,self.headers
        u = urlsplit(self.path)
        p,q = u.path,dict(parse_qsl(u.query))
        host = h.get('x-test-host',h.get('host'))
        if host in ('store.quark.cn','cdn.quark.cn'):
            return self.storage(s,h,p,host)
        assert h.get('x-test-host') and h['x-agent-id']
        s.calls[p] += 1
        assert uuid.UUID(q['req_id']).version == 4 and q['req_id'] not in s.requests
        s.requests.add(q['req_id'])
        assert h['content-type']=='application/json' and h['accept']=='application/json'
        if host == 'drive-pc.quark.cn':
            assert not any(k in h for k in ['x-pan-token','x-pan-client-id','x-pan-tm']) and q['pr']=='ucpro' and q['fr']=='third'
        else:
            assert host=='open-api-drive.quark.cn'
            assert h['x-pan-client-id']==app['clientId']
            assert abs(int(h['x-pan-tm'])-time.time()*1000)<300000
            raw = '&'.join([self.command,p,h['x-pan-tm'],app['signKey']])
            assert h['x-pan-token']==hashlib.sha256(raw.encode()).hexdigest()
        b = json.loads(self.rfile.read(int(h['content-length']))) if self.command=='POST' else {}
        if p.endswith('/get_authorize_page_url'):
            assert b['client_id']==app['clientId'] and b['client_device_id'] and b['agent_id']==h['x-agent-id']
            s.device = b['client_device_id']
            return self.ok(dict(authorize_page_url='https://pan.quark.cn/auth?page_code=page#/agent-oauth',page_code='page',device_id='device'))
        if p.endswith('/get_aac_by_pagecode'):
            assert q['page_code']=='page'
            return self.ok(dict(status='success',agent_auth_code='example'))
        if p.endswith('/agent_auth_code'):
            assert q['agent_auth_code']=='example' and q['client_device_id']==s.device
            s.connected = True
            return self.ok(dict(status='confirmed',access_token=s.access,refresh_token=uuid.uuid4().hex,
                                user_id=s.uid,device_id='device',access_token_expires_at=int(time.time())+7200))
        assert h['authorization']=='Bearer '+s.access
        if p.endswith('/user/info'):
            return self.ok(dict(user_id=s.uid,nickname='Tester'))
        assert q['access_token']==s.access
        if not p.endswith('/get_download_url'):
            assert q['device_id']=='device'
        self.route(s,h,p,q,b)

    do_POST = do_PUT = do_GET

    def route(self,s,h,p,q,b):
        if p in ('/open/v1/file/list','/agent/v1/file/search'):
            search = p.endswith('search')
            if b.get('parent_fid')=='limit':
                s.calls['limit']+=1
                if s.calls['limit']==1:
                    return self.reply(429,b'{"status":-1,"errno":429}')
            if b.get('parent_fid') not in ('browse',None):
                return self.ok(dict(file_list=[],last_page=True))
            if search:
                page = b['page']
                assert b['use_search_id'] and b['search_type']=='doc' and b['keyword']=='test'
                assert b.get('search_id')==('match' if page>1 else None)
            else:
                assert b['sort']=='updated_at:desc'
                page = int(b.get('query_cursor',{}).get('token',1))
            assert page<=3
            items = [dict(fid=str(n),file_name=f'test{n}',size=n, file_type=1,
                          full_path=[dict(fid='root',file_name='home')])
                     for n in (page,page+1)]
            if search:
                if page>1:
                    items[0]['size']=99
                return self.ok(dict(file_list=items,search_id='match',has_more=page<3),
                               **({} if page==3 else dict(member_hint='membership' if page==2 else 'first')))
            return self.ok(dict(file_list=items,last_page=page==3,next_query_cursor=dict(version='1',token=str(page+1))))
        if p=='/open/v1/dir':
            name = b['dir_path']
            assert b.get('pdir_fid')=={'相册':None,'旅行':'album'}[name]
            return self.ok(dict(fid={'相册':'album','旅行':'trip'}[name]))
        if p=='/open/v1/file/get_download_url':
            fid = b['fid']
            assert b==dict(fid=fid) and 'device_id' not in q
            file = s.files[fid]
            s.calls['lookup',fid]+=1
            return self.ok(dict(fid=fid,file_name=fid,size=file.stat().st_size,
                                download_url=f'https://store.quark.cn/{fid}?v={s.calls["lookup",fid]}'))
        if p=='/open/v1/file/upload_pre':
            name = b['file_name']
            assert name not in s.tasks
            task = s.tasks[name] = Upload(s,name,b,h)
            if name=='instant':
                s.files[name]=task.source
                return self.ok(dict(finish=True,fid=name))
            data = dict(task_id=name,part_size=task.part,common_headers={'x-upload':'example'})
            if task.form:
                data['upload_urls']=[task.grant(1)]
            return self.ok(data)
        if b.get('task_id') in s.tasks:
            t = s.tasks[b['task_id']]
            if p=='/open/v1/file/update/hash':
                assert b==dict(task_id=t.name,sha1=t.sha,md5=t.md5) and not t.form
                assert t.hashes==0 or (t.name=='retry' and t.finishes==1)
                assert t.size<=100*MiB or t.done or t.resumed
                t.hashes+=1
                return self.ok({})
            if p=='/open/v1/file/get_upload_urls':
                assert t.size>100*MiB or t.hashes
                parts = b['part_info_list']
                assert 1<=len(parts)<=100 and set(b)=={'task_id','part_info_list'}
                urls=[]
                for part in parts:
                    n=part['part_number']
                    assert part==t.parts[n] and n not in t.done
                    urls.append(t.grant(n))
                return self.ok(dict(upload_urls=urls[::-1]))
            if p=='/open/v1/file/list_uploaded_parts':
                t.resumed=True
                return self.ok(dict(finish_status=2 if t.complete else 0,fid=t.name,uploaded_parts=[dict(p,etag=p['etag'].strip('"')) for p in t.etags()]))
            if p=='/open/v1/file/upload_finish':
                assert not t.complete and (t.form or t.hashes)
                assert b==dict(task_id=t.name,part_info_list=t.etags()) and set(t.parts)==t.done
                t.finishes+=1
                if t.name=='retry' and t.finishes==1:
                    return self.reply(200,b'{"status":-1,"errno":43009}')
                assert t.name!='retry' or t.hashes==2
                s.files[t.name]=t.dest
                t.complete=True
                self.cut('finish',t.name)
                return self.ok(dict(finish=True,fid=t.name))
        return self.operation(s,p,q,b)

    def cut(self,point,name):
        callback = self.server.cuts.pop((point,name),None)
        if callback:
            callback()
            return True

    def storage(self,s,h,p,host):
        if self.command=='PUT':
            _,name,num=unquote(p).split('/')
            t=s.tasks[name]
            n=int(num)
            length=t.parts[n]['part_size']
            assert h['authorization']==t.signatures[n] and h['x-upload']=='example'
            assert not h.get('cookie') and not h.get('x-pan-token') and int(h['content-length'])==length
            assert n not in t.done
            s.calls['put',name]+=1
            if name=='renew' and n==1 and not s.calls['renew']:
                self.rfile.read(length)
                s.calls['renew']+=1
                return self.reply(403)
            with t.dest.open('r+b') as out:
                out.seek((n-1)*t.part)
                while length:
                    chunk=self.rfile.read(min(length,256*1024))
                    if not chunk or self.cut('put',name):
                        return
                    out.write(chunk)
                    length-=len(chunk)
            assert n not in t.done
            t.done.add(n)
            self.cut('restart',name)
            if not self.cut('ack',name):
                self.reply(200,ETag=f'"{n:032X}"')
            return
        name=p[1:]
        f=s.files[name]
        size=f.stat().st_size
        assert not h.get('authorization')
        proxied=bool(h.get('x-test-host'))
        s.calls['proxy' if proxied else 'direct',name]+=1
        if host=='store.quark.cn':
            assert h['cookie']==f'x_pan_client_id={app["clientId"]};x_pan_access_token={s.access}'
            if name=='expired' and s.calls['expired']:
                assert self.path!=s.old_url
            if name=='expired' and not s.calls['expired']:
                s.old_url=self.path
                s.calls['expired']+=1
                return self.reply(403)
            if name=='redirect' and h.get('If-Range'):
                return self.reply(302,Location='https://cdn.quark.cn/redirect')
        else:
            assert not h.get('cookie') and h['If-Range']=='"v1"'
            s.calls['redirects']+=1
        assert h.get('Range'), 'range'
        assert h.get('x-original-encoding',h['accept-encoding'])=='identity', 'encoding'
        if h['accept-encoding']!='identity':
            s.encoding=h['accept-encoding']
            s.calls['encoding-rewritten']+=1
        a,b=map(int,h['Range'][6:].split('-'))
        assert 0<=a<=b<size
        if name=='change' and a and f.name=='change':
            f=s.files[name]=s.tmp/'second'
        etag='"v2"' if f.name=='second' else '"v1"'
        if h.get('If-Range') and h['If-Range']!=etag:
            return self.reply(200,f.read_bytes(),ETag=etag)
        with f.open('rb') as source:
            source.seek(a)
            data=source.read(b-a+1)
        self.send_response(206)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('ETag',etag)
        self.send_header('Content-Range',f'bytes {a}-{b}/{size}')
        self.end_headers()
        self.wfile.write(data[:65536])
        if not a or not self.cut('range',name):
            self.wfile.write(data[65536:])

    def operation(self,s,p,q,b):
        row=dict(fid='one',file_name='first',share_fid_token='item')
        if p.endswith('/file/info'):
            return self.ok(dict(fid=q['fid'],filename='Saved',parent_fid='0',file_type='0',full_path=[]))
        if p.endswith('/file/rename/batch'):
            assert b['operation']=='RENAME' and re.fullmatch('[a-f0-9]{16}',b['batch_id'])
            assert b['rename_list']==[dict(fid='one',file_name='new',origin_file_name='old')]
            return self.ok(dict(finish=True,total=1,success_count=1))
        if p.endswith('/file/move'):
            if 'operation' not in b:
                assert b==dict(fid_list=['one'],to_pdir_fid='dest',action_type=1)
            elif b['operation']=='MOVE':
                assert b['action_type']==3 and b['to_pdir_fid']=='dest' and b['organize_task_id']
                assert b['move_list']==[dict(fid='file',parent_fid='home',origin_name='name')]
                s.batch=b['batch_id']
            else:
                assert b==dict(operation='REVERT',batch_id=s.batch,action_type=3)
            return self.ok(dict(finish=True))
        if p.endswith('/file/batch/result'):
            return self.ok(dict(success_count=1,fail_count=0,skip_count=0))
        if p=='/1/clouddrive/share/sharepage/v2/detail':
            assert b['pwd_id']=='demo' and b['page']==1 and b['size'] in (1,200)
            data=dict(token_info=dict(title='Album',stoken='private-key'),
                      detail_info=dict(share=dict(file_num=1),list=[row]))
            return self.reply(200,json.dumps(dict(status=200,code=0,data=data)).encode())
        if p.endswith('/share/saveas'):
            expected=dict(pwd_id='demo',stoken='private-key',save_all=True)
            if s.calls[p]>1:
                expected.update(mode='inc',to_pdir_fid='dest')
            assert b==expected
            return self.ok(dict(task_id='save'+str(s.calls[p])))
        if p.endswith('/share/inc_update_files'):
            return self.ok(dict(share_inc_update=dict(list=[row],total=1)))
        if p.endswith('/share/save_as_dir'):
            return self.ok(dict(pdir_fid='dest',pdir_name='Saved'))
        if p.endswith('/task/query'):
            assert b==dict(task_id='save'+str(s.calls[p]))
            return self.ok(dict(status=2,task_id=b['task_id']))
        if p.endswith('/assistant/ask'):
            assert b==dict(intent='qa',query='What?',fid_list=['one'],wait_for_refresh=True)
            return self.ok(dict(task_id='answer',finish=0))
        if p.endswith('/assistant/ask/pull_result'):
            assert b==dict(task_id='answer',get_process_msg=True)
            return self.ok(dict(task_id='answer',finish=1,finish_reason='STOP',text_block=dict(text='done')))
        raise AssertionError('unexpected operation')


lib = ctypes.CDLL(str(next((Path(sys.base_prefix)/'DLLs').glob('libcrypto-*.dll'))) if os.name=='nt'
                  else ctypes.util.find_library('crypto'))


class Upload:
    def __init__(self,s,name,b,h):
        self.name=name
        self.source=s.tmp/'sources'/name if name!='照片.bin' else s.tmp/'sources/相册/旅行/照片.bin'
        self.size=size=self.source.stat().st_size
        self.dest=s.tmp/uuid.uuid4().hex
        self.dest.touch()
        self.done=set()
        self.signatures={}
        self.hashes=self.finishes=0
        self.complete=self.resumed=False
        self.form=size<=10*MiB
        self.part=max(size,1) if self.form else 32*MiB if size>=2**31 else 4*MiB+int(name=='post')
        ctx=(ctypes.c_uint32*64)()
        assert lib.SHA1_Init(ctx)==1
        self.parts={}
        sha,md5=hashlib.sha1(),hashlib.md5()
        expected=dict(file_name=name,size=size,parallel_upload=True,hash_update=not self.form,
                      agent_id=h['x-agent-id'],proof_version='v1',sha1='',format_type='application/octet-stream')
        if name=='照片.bin':
            expected.update(pdir_fid='trip')
        with self.source.open('rb') as f:
            for i,raw in enumerate([s.uid+h['x-pan-token'],str(size)],1):
                seed=hashlib.md5(hashlib.md5(raw.encode()).hexdigest().encode()).hexdigest()
                f.seek(int(seed[:16],16)%(size or 1))
                expected[f'proof_seed{i}']=seed
                expected[f'proof_code{i}']=base64.b64encode(f.read(8)).decode()
            f.seek(0)
            for n,pos in enumerate(range(0,max(1,size),self.part),1):
                length=min(self.part,size-pos)
                entry=self.parts[n]=dict(part_number=n,part_size=length)
                if pos:
                    entry['parallel_sha1_ctx']=dict(part_offset=pos,h=ctx[:5])
                while length:
                    data=f.read(min(length,MiB))
                    assert data and lib.SHA1_Update(ctx,data,ctypes.c_size_t(len(data)))==1
                    sha.update(data)
                    md5.update(data)
                    length-=len(data)
        self.sha,self.md5=sha.hexdigest(),md5.hexdigest()
        if self.form:
            self.parts[1]['parallel_sha1_ctx']=dict(part_offset=0,h=ctx[:5])
            expected.update(sha1=self.sha,md5=self.md5,part_info_list=[self.parts[1]])
        assert b==expected

    def grant(self,n):
        self.signatures[n]=uuid.uuid4().hex
        from urllib.parse import quote
        return dict(part_number=n,upload_url=f'https://store.quark.cn/{quote(self.name)}/{n}',
                    signature_info=dict(signature=self.signatures[n]))

    def etags(self):
        return [dict(part_number=n,etag=f'"{n:032X}"') for n in sorted(self.done)]

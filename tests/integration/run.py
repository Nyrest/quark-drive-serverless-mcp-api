"""Run after npm run build. Requires Python 3.12+, requests and psutil."""
import concurrent.futures as cf
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time
import traceback
import uuid

import psutil
import requests
from fake import Fake, MiB

# The local fixture is the sole permitted storage destination.
os.environ['NO_PROXY']='127.0.0.1,localhost'
root = Path.cwd()
script = root / 'skills/quark-drive/scripts/quark_drive.py'
origin = 'https://drive.integration.workers.dev'
node = ['node', str(root / 'node_modules/wrangler/bin/wrangler.js')]
env = dict(os.environ, WRANGLER_HIDE_BANNER='true', WRANGLER_SEND_METRICS='false', PYTHONUTF8='1')
failures = []


def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def stop():
    if worker.poll() is None:
        children = psutil.Process(worker.pid).children(recursive=True)
        for p in children + [psutil.Process(worker.pid)]:
            try:
                p.kill()
            except psutil.NoSuchProcess:
                pass
        psutil.wait_procs(children, timeout=3)
        worker.wait()


def start():
    global worker
    worker = sp.Popen(node + ['dev', '--local', '--persist-to', str(tmp/'state'), '--config', 'dist/server/wrangler.json',
                             '--port', str(local), '--inspector-port', str(port()), '--log-level', 'error'],
                      env=env, cwd=tmp, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    for _ in range(150):
        assert worker.poll() is None, 'wrangler exited'
        try:
            if requests.get(base + '/healthz', timeout=1).ok:
                return
        except requests.RequestException:
            pass
        time.sleep(.1)
    raise TimeoutError()


def prepare():
    for directory in ['dist', 'migrations']:
        shutil.copytree(directory, tmp / directory)
    shutil.copy('wrangler.jsonc', tmp)
    (tmp / '.dev.vars').write_text('BETTER_AUTH_SECRET=' + secrets.token_hex(32))
    sp.run(node + ['d1', 'migrations', 'apply', 'DB', '--local','--persist-to',str(tmp/'state')], cwd=tmp, env=env,
           stdout=sp.DEVNULL, check=True)
    server = tmp / 'dist/server'
    cfg = server / 'wrangler.json'
    config = json.loads(cfg.read_text())
    config.update(main='local.js', configPath=str(tmp/'wrangler.jsonc'), userConfigPath=str(tmp/'wrangler.jsonc'))
    cfg.write_text(json.dumps(config))
    # Only the throwaway Wrangler tree has this loopback transport.
    (server/'network.js').write_text("""
const send = globalThis.fetch.bind(globalThis)
globalThis.fetch = (input, init) => {
  const r = new Request(input, init)
  const u = new URL(r.url)
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.quark.cn')) throw Error('Unexpected network')
  const proxy = new Request('http://127.0.0.1:PORT' + u.pathname + u.search, r)
  proxy.headers.set('x-test-host', u.host)
  proxy.headers.set('x-original-encoding', r.headers.get('accept-encoding') || '')
  return send(proxy, { redirect: 'manual' })
}
""".replace('PORT', str(fake.server_port)))
    (server/'local.js').write_text("""
import './network.js'
import service from './index.js'
export * from './index.js'
export default {
  fetch(request, ...args) {
    const u = new URL(request.url)
    const r = new Request('ORIGIN' + u.pathname + u.search, request)
    r.headers.set('host', new URL(r.url).host)
    return service.fetch(r, ...args)
  }
}
""".replace('ORIGIN', origin))
    resolver = next(server.glob('assets/*server-fn-resolver*.js')).read_text(encoding='utf8')
    for key, fn in re.findall(r'"?([a-f0-9]{64})"?: \{\s*functionName: "(\w+)_createServerFn_handler"', resolver):
        functions[fn] = key
    shutil.copy(tmp/'.dev.vars',server)
    (tmp/'sitecustomize.py').write_text("""
import http.client, os, socket, sys
def connect(self):
    if self.host != 'store.quark.cn':
        raise OSError('Unexpected TLS destination')
    self.sock = socket.create_connection(('127.0.0.1', PORT), self.timeout)
http.client.HTTPSConnection.connect = connect
def audit(event, args):
    if event == 'socket.connect' and args[1][0] != '127.0.0.1':
        raise OSError('Unexpected connection')
    if event == 'os.rename' and os.getenv('CUT_REPLACE') == os.path.basename(str(args[1])):
        os.kill(os.getpid(), 9)
sys.addaudithook(audit)
def profile(frame, event, arg):
    if frame.f_code.co_name=='hashes' and event=='c_return' and getattr(arg,'__name__','')=='read':
        os.kill(os.getpid(), 9)
if os.getenv('CUT_HASH'):
    sys.setprofile(profile)
""".replace('PORT', str(fake.server_port)))


def rpc(fn, **fields):
    payload = sp.check_output(['node', '-e', """
process.stdout.write(JSON.stringify(require('seroval').toJSON({data: JSON.parse(require('fs').readFileSync(0,'utf8'))})))
"""], input=json.dumps(fields).encode())
    r = session.post(base + '/_serverFn/' + functions[fn], data=payload,
                     headers={'Content-Type':'application/json','x-tsr-serverfn':'true'})
    assert r.ok, (fn,r.status_code)
    def decode(v):
        if 'p' in v:
            return dict(zip(v['p']['k'], map(decode,v['p']['v'])))
        return v.get('s')
    j = r.json()
    result = decode(j.get('t') if isinstance(j.get('t'),dict) else j)
    assert 'result' in result and result['result'] is not None, (fn, list(result))
    return result['result']


def bind():
    rpc('startConnection')
    for _ in range(12):
        rpc('connectionStatus')
        if fake.connected:
            return
        time.sleep(.5)
    raise TimeoutError('binding')


def setup():
    global pat, proxy
    session.headers.update({'Origin':origin,'Sec-Fetch-Site':'same-origin'})
    credentials = dict(email='admin@example.com', password=secrets.token_hex(20))
    assert rpc('claimOwner', **credentials)['status'] == 'created'
    r = session.post(base+'/api/auth/sign-in/email', json=credentials)
    assert r.ok, r.status_code
    session.headers['Cookie'] = '; '.join(f'{c.name}={c.value}' for c in session.cookies)
    bind()
    pat = rpc('issueToken',name='full',scopes=['drive.read','drive.write','transfer','transfer.direct','share','ai'])['token']
    proxy = rpc('issueToken',name='proxy',scopes=['transfer'])['token']
    print('dashboard ready',flush=True)


def main():
    prepare()
    try:
        start()
        setup()
        groups()
    finally:
        stop()
        fake.shutdown()
    assert not failures and not fake.errors, 'integration failures'


def execute():
    global tmp, fake, local, base, session, functions
    assert __debug__
    sys.stdout.reconfigure(encoding='utf8')
    local = port()
    base = f'http://127.0.0.1:{local}'
    session = requests.Session()
    functions = {}
    with tempfile.TemporaryDirectory() as folder:
        tmp = Path(folder)
        fake = Fake(tmp)
        main()

def cli(*args, token=None, state=None, cut=None, expect=None, watch=False, fields=None):
    state=state or tmp/uuid.uuid4().hex
    options=dict(env, QUARK_DRIVE_URL=base,QUARK_DRIVE_TOKEN=token or pat,QUARK_DRIVE_STATE=str(state),
                 PYTHONPATH=str(tmp), CUT_HASH='yes' if cut and cut[0]=='hash' else '', CUT_REPLACE=str(cut[1].name) if cut and cut[0]=='replace' else '')
    start_at=time.monotonic()
    proc=sp.Popen([sys.executable,script,*args],env=options,stdout=sp.PIPE,stdin=sp.PIPE,stderr=sp.DEVNULL)
    if fields is not None:
        proc.stdin.write(json.dumps(fields).encode())
        proc.stdin.flush()
    proc.stdin.close()
    proc.stdin=None
    if cut and cut[0] not in ('replace','hash'):
        fake.cuts[cut]=proc.kill
    peak=worker_peak=0
    while proc.poll() is None:
        if time.monotonic()-start_at>180:
            proc.kill()
            raise TimeoutError()
        if watch:
            try:
                peak=max(peak,psutil.Process(proc.pid).memory_info().rss)
                worker_peak=max(worker_peak,*[0]+[p.memory_info().rss for p in psutil.Process(worker.pid).children(recursive=True)
                                                   if 'workerd' in p.name()])
            except psutil.NoSuchProcess:
                pass
        time.sleep(.005 if cut else .04)
    if watch:
        print('peak MiB',args[0],round(peak/MiB,1),round(worker_peak/MiB,1),flush=True)
    out,_=proc.communicate()
    if cut:
        assert proc.returncode and not out, (cut[0],proc.returncode)
        return next(path.stem for path in state.glob('*.json') if '"phase"' in path.read_text(encoding='utf8'))
    result=json.loads(out)
    if expect:
        assert result.get('error')==expect,(expect,result.get('error'))
        return result
    if proc.returncode:
        raise ValueError(args[0],result.get('error'),[e.get('error') for e in result.get('errors',[])])
    rows=[json.loads(row) for row in Path(result['report']).read_text(encoding='utf8').splitlines()] if 'report' in result else []
    return result,rows


def check(label,action,*args):
    try:
        action(*args)
        print('PASS',label,flush=True)
    except Exception as e:
        failures.append(label)
        print('FAIL',label,type(e).__name__,str(e)[:140] if isinstance(e,(ValueError,AssertionError,KeyError)) else '',
              [(f.name,f.lineno) for f in traceback.extract_tb(e.__traceback__)[-4:]],flush=True)


def find():
    r,rows=cli('find','--keyword','test','--search-type','doc','--min-bytes','2','--max-bytes','3')
    assert [x['fid'] for x in rows]==['2','3']
    assert rows[0]['ancestors']==[dict(fid='root',name='home')]
    assert r['notices']==[dict(kind='member_hint',text='membership')]
    _,rows=cli('find','--parent-fid','browse')
    assert [x['fid'] for x in rows]==['1','2','3','4']


def compare(a,b):
    assert a.stat().st_size==b.stat().st_size
    with a.open('rb') as left,b.open('rb') as right:
        while block:=left.read(MiB):
            assert block==right.read(MiB)


def source(path,size):
    path.parent.mkdir(parents=True,exist_ok=True)
    with path.open('wb') as f:
        if size==2**31:
            if os.name=='nt':
                import ctypes,msvcrt
                count=ctypes.c_ulong()
                assert ctypes.windll.kernel32.DeviceIoControl(msvcrt.get_osfhandle(f.fileno()),0x900c4,
                       None,0,None,0,ctypes.byref(count),None)
            f.truncate(size)
            for pos in range(0,size,MiB):
                f.seek(pos)
                f.write(os.urandom(32))
        else:
            while size:
                size-=f.write(os.urandom(min(size,MiB)))
    return path


def upload(name,size,point=None):
    path=source(tmp/'sources'/('相册/旅行' if name=='照片.bin' else '')/name,size)
    state=tmp/uuid.uuid4().hex
    big=size==2**31
    args=['upload',path if name!='照片.bin' else path.parent.parent,'--workers','1' if point else '4']
    begin=time.monotonic()
    if point:
        job=cli(*args,state=state,cut=(point,name),watch=big)
        args=['resume',job]
    _,rows=cli(*args,state=state,watch=big)
    if big:
        print('upload MiB/s',round(2048/(time.monotonic()-begin),1))
    assert fake.tasks[name].finishes==(0 if name=='instant' else 2 if name=='retry' else 1)
    compare(path,fake.files[name])
    if name=='instant':
        assert rows[0]['instant'] and not fake.calls['put',name]
    else:
        task=fake.tasks[name]
        assert fake.calls['put',name]==len(task.parts)+int(name in ('put','renew'))
        if point or name=='renew':
            assert task.resumed or point=='finish'


def restart():
    def reboot():
        stop()
        start()
    fake.cuts['restart','restart']=reboot
    upload('restart',13*MiB)
    assert ('restart','restart') not in fake.cuts


def download(name,direct=True,point=None):
    big=name=='large'
    if not big:
        fake.files[name]=source(tmp/name,9*MiB+1)
    out=tmp/uuid.uuid4().hex
    out.mkdir()
    dest=out/name
    if point=='replace':
        dest.write_bytes(b'old')
    state=tmp/uuid.uuid4().hex
    kwargs=dict(state=state,token=pat if direct else proxy,watch=big)
    args=['download',name,'--output',out,'--overwrite','--workers','1']
    begin=time.monotonic()
    if point:
        job=cli(*args,**kwargs,cut=(point,dest if point=='replace' else name))
        if point=='replace':
            assert dest.read_bytes()==b'old'
        args=['resume',job]
    cli(*args,**kwargs)
    if big:
        print('download MiB/s',round(2048/(time.monotonic()-begin),1))
    assert fake.calls['direct' if direct else 'proxy',name] and not fake.calls['proxy' if direct else 'direct',name]
    compare(dest,fake.files[name])
    if name=='redirect':
        assert fake.calls['redirects']
    if name=='expired':
        assert fake.calls['expired']==1
    if name=='change':
        assert fake.files[name].name=='second'


def groups():
    selected=sys.argv[1:] or list('1234567')
    def batch(number,cases):
        if str(number) in selected:
            for label,fn,*args in cases:
                check(label,fn,*args)
    with cf.ThreadPoolExecutor(3) as pool:
        a=pool.submit(batch,1,[('pagination',find)])
        b=pool.submit(batch,2,[(n,upload,n,size) for n,size in [('form',10*MiB),('empty',0),('instant',317),
                     ('pre',12*MiB),('boundary',100*MiB),('post',101*MiB),('照片.bin',501)]])
        c=pool.submit(batch,3,[('direct',download,'direct'),('proxy',download,'proxy',False),('redirect',download,'redirect',False)])
        for future in (a,b,c):
            future.result()
    batch(4,[(n,upload,n,64*MiB,n) for n in ('hash','put','ack','finish')]+
          [('range',download,'range',False,'range'),('replace',download,'replace',True,'replace'),('worker restart',restart)])
    batch(5,[('large up',upload,'large',2**31,'ack'),('large down',download,'large',True,'range')])
    if '6' in selected:
        source(tmp/'second',9*MiB+1)
    batch(6,[('expired GET',download,'expired'),('expired PUT',upload,'renew',13*MiB),('change',download,'change',False),('43009',upload,'retry',11*MiB)])


    batch(6,[('429',throttle),('token',auth),('switch',switch)])
    if '7' in selected:
        mcp=Mcp()
        with cf.ThreadPoolExecutor(3) as pool:
            for f in [pool.submit(check,fn.__name__,fn,mcp) for fn in (rename,move,organize,share,ask,reads)]:
                f.result()
        print('REST confirmation unavailable for files.move and assistant.ask. Both execute on submission.')
    print('Accepted PUTs',sum(len(t.done) for t in fake.tasks.values()),'finish calls',sum(t.finishes for t in fake.tasks.values()))
    print('workerd encoding rewrites',fake.calls['encoding-rewritten'],getattr(fake,'encoding',None))

def call(op,**fields):
    return cli('call',op,'--input','-',fields=fields)[1][0]['data']


def approved(op,**fields):
    preview=cli('call',op,'--input','-',fields=fields,expect='confirmation_required')['preview']
    assert preview['summary']
    return call(op,confirmationId=preview['confirmationId'],**fields)


def throttle():
    cli('find','--parent-fid','limit')
    assert fake.calls['limit']==2


def auth():
    token=rpc('issueToken',name='limited',scopes=['drive.read'])
    cli('list',token=token['token'],expect='forbidden')
    rpc('revokePersonalToken',id=token['id'])
    cli('status',token=token['token'],expect='unauthorized')


def switch():
    name='switch'
    fake.files[name]=source(tmp/name,10*MiB)
    state=tmp/'switch-state'
    out=tmp/'switch-out'
    job=cli('download',name,'--output',out,'--workers','1',token=proxy,state=state,cut=('range',name))
    def connect(uid):
        generation=cli('status')[0]['result']['generation']
        rpc('disconnectQuark',generation=generation,confirm=True)
        fake.uid=uid
        fake.connected=False
        bind()
    count=fake.calls['proxy',name]
    connect('1002')
    try:
        cli('resume',job,state=state,token=proxy,expect='account_changed')
        assert not (out/name).exists() and fake.calls['proxy',name]==count
    finally:
        connect('1001')
    cli('resume',job,state=state,token=proxy)
    compare(out/name,fake.files[name])


class Mcp:
    def __init__(self):
        self.headers={'Authorization':'Bearer '+pat,'Accept':'application/json, text/event-stream'}
        reply=self.send('initialize',dict(protocolVersion='2025-11-25',capabilities={},clientInfo=dict(name='tester',version='1')))
        self.headers['MCP-Protocol-Version']=reply['protocolVersion']
        self.send('notifications/initialized',{},True)

    def send(self,method,params,notify=False):
        body=dict(jsonrpc='2.0',method=method,params=params)
        if not notify:
            body['id']=uuid.uuid4().hex
        r=requests.post(base+'/mcp',json=body,headers=self.headers,timeout=15)
        assert r.ok,r.status_code
        if notify:
            return
        if r.headers['Content-Type'].startswith('text/event-stream'):
            data=next(json.loads(l[6:]) for l in r.content.decode('utf8').split('\n') if l.startswith('data: {'))
        else:
            data=r.json()
        assert data['id']==body['id'] and 'result' in data,method
        return data['result']

    def compare(self,tool,action,expected,**fields):
        params=dict(name='quark_'+tool,arguments=dict(request=dict(action=action,**fields)))
        reply=self.send('tools/call',params)
        assert not reply.get('isError'),action
        actual=reply['structuredContent']['data']
        assert expected==actual,(action,[k for k in set(expected)|set(actual) if expected.get(k)!=actual.get(k)])


def wait_result(mcp,op,tool,action,**fields):
    for _ in range(25):
        result=call(op,**fields)
        if result['status'] not in ('running','approved'):
            assert result['status'] in ('success','completed'),(op,result['status'])
            mcp.compare(tool,action,result,**fields)
            return result
        time.sleep(.35)
    raise TimeoutError()


def reads(mcp):
    for action,fields in [('list',dict(parentFid='browse',all=True)),
                          ('search',dict(keyword='test',searchType='doc',all=True,minBytes=2))]:
        mcp.compare('browse',action,call('files.'+action,**fields),**fields)


def rename(mcp):
    path=tmp/'rename.json'
    path.write_text(json.dumps([dict(fid='one',old_name='old',new_name='new')]))
    preview=cli('rename',path)[0]
    cli('rename',path,'--approve',preview['report'])
    wait_result(mcp,'rename.status','rename_read','status',batchId=preview['result']['batchId'])
    assert fake.calls['/open/v1/file/rename/batch']==1


def move(mcp):
    assert call('files.move',fids=['one'],targetFid='dest')['status']=='completed'
    mcp.compare('browse','metadata',call('files.metadata',fid='dest'),fid='dest')


def organize(mcp):
    task=call('organize.init')['taskId']
    item=dict(fid='file',parent_fid='home',origin_name='name')
    plan=dict(version=4,new_folders=[],operations=[dict(op='move',to='dest',items=[item])])
    call('organize.propose',taskId=task,candidates=[dict(candidateId='test',proposal=plan)])
    assert call('organize.check',taskId=task)['results'][0]['valid']
    data=dict(taskId=task,candidateId='test')
    preview=call('organize.preview',**data)
    mcp.compare('organize_read','preview',preview,**data)
    data['digest']=preview['plan_digest']
    call('organize.approve',**data)
    call('organize.apply',**data)
    wait_result(mcp,'organize.status','organize_read','status',taskId=task)
    approved('organize.undo',taskId=task)
    assert wait_result(mcp,'organize.status','organize_read','status',taskId=task)['phase']=='undo'


def share(mcp):
    url='https://pan.quark.cn/s/demo'
    for submit,op in [(approved,'share.save'),(call,'share.save_update'),(approved,'share.save_update')]:
        job=submit(op,url=url)
        wait_result(mcp,'share.result','share_read','result',jobId=job['jobId'])
    assert fake.calls['/open/v1/share/saveas']==3


def ask(mcp):
    job=call('assistant.ask',intent='qa',query='What?',fids=['one'])
    result=wait_result(mcp,'assistant.result','jobs','assistant_result',jobId=job['jobId'])
    assert result['text_block']['text']=='done' and fake.calls['/open/v1/assistant/ask']==1


if __name__=='__main__':
    execute()

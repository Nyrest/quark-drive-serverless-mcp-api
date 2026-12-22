import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { resolve } from 'node:path'
const [lang, p] = process.argv.slice(2),
  port = Number(p),
  zh = lang === 'zh',
  phone = process.env.UI_SWAP ? !zh : zh,
  origin = `http://localhost:${port}`
const password = randomBytes(24).toString('hex')
const server = await createServer({
  logLevel: 'silent',
  cacheDir: '.wrangler/vite',
  server: {
    fs: {
      allow: [
        process.cwd(),
        resolve('node_modules'),
        (await import('node:fs')).realpathSync.native('node_modules'),
      ],
    },
    host: 'localhost',
    port,
    strictPort: true,
  },
  plugins: [
    {
      name: 'local-fixture',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/src/server/durable/account-engine.ts')) {
          const fake = `(url,init)=>fakeDrive(url,env.DB)`
          assert(code.includes('(url, init) => fetch(url, init)'))
          return `${code.replace('(url, init) => fetch(url, init)', fake)}\nasync function fakeDrive(url,db){
 const ok=data=>Response.json({status:0,data})
 const state=await db.prepare("SELECT value FROM settings WHERE key='fixture'").first('value')
 switch(url.pathname.split('/').pop()){
 case 'get_authorize_page_url':return ok({page_code:'sample-code',authorize_page_url:'https://pan.quark.cn/fixture?page_code=sample-code#/agent-oauth'})
 case 'get_aac_by_pagecode':return ok(state==='approved'?{status:'success',agent_auth_code:'approved'}:{status:'pending'})
 case 'agent_auth_code':if(state==='expired-code')return ok({status:'expired'});if(state==='invalid-code')return Response.json({status:-1,errno:102});return ok({status:'confirmed',user_id:'demo',access_token:'fixture',refresh_token:'fixture',device_id:'demo',access_token_expires_at:Date.now()+3600000})
 case 'rotate':await new Promise(resolve=>setTimeout(resolve,500));return ok({access_token:'fixture',refresh_token:'fixture',expires_in:7200})
 case 'info':return ok({nickname:'Alex'})
 case 'get_vip_info':return state==='expired'?Response.json({status:-1,errno:11000}):ok({vip_type:'VIP',used:53687091200,capacity:137438953472})
 default:throw Error('Unexpected fixture request')
 }
 }`
        }
        if (id.endsWith('/src/server/durable/account.ts')) {
          return code.replace(
            'async status() {',
            `async expireFixture(unavailable){
            await this.#engine.change(s=>{ if(unavailable)s.grant.renewalUnavailable=true;else s.grant.expiresAt=Date.now()-1; s.grant.nextRefreshAt=null })
          }
          async status() {`,
          )
        }
        if (id.endsWith('/src/worker.ts')) {
          return code.replace(
            "if (p === '/healthz')",
            `if(p==='/fixture'){
 const value=url.searchParams.get('state')
 if(value==='past-expiry'||value==='unavailable'){
 await env.ACCOUNT.getByName('account').expireFixture(value==='unavailable')
 }else if(value==='race'||value==='interrupt'){
 await env.DB.prepare("UPDATE transfers SET status='publishing', transferred=size, updated_at=? WHERE name='Report.pdf'").bind(Date.now()-(value==='interrupt'?610000:0)).run()
 }else if(value==='lock'){
 await env.DB.prepare("UPDATE transfers SET lease_until=? WHERE name='Report.pdf'").bind(Date.now()+60000).run()
 }else if(value==='seed'){
 for(const [status,name,transferred] of [['downloading','Report.pdf',800],['uploading','Photos.zip',3496570000],['completed','Notes.pdf',1048576],['failed','Music.zip',0]]){
 const item={id:crypto.randomUUID(),createdAt:Date.now(),errorCode:status==='failed'?'upstream':undefined,direction:status==='completed'||status==='downloading'?'download':'upload',name,size:status==='completed'?1048576:5368709120,directory:false}
 const {seal}=await import('./server/crypto')
 const {accountKey}=await import('./server/durable/account-state')
 const cipher=await seal(env.BETTER_AUTH_SECRET,'transfer','fixture:'+item.id,JSON.stringify({accountKey:await accountKey(env.BETTER_AUTH_SECRET,'demo')}))
 await env.DB.prepare('INSERT INTO transfers(id,principal,direction,name,status,size,created_at,updated_at,details,transferred,state) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(item.id,'fixture',item.direction,name,status,item.size,item.createdAt,item.createdAt,JSON.stringify(item),transferred,cipher).run()
 }
 }else await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('fixture',?)").bind(value).run()
 return Response.json({ok:true})
 }
 if (p === '/healthz')`,
          )
        }
      },
    },
  ],
})
await server.listen()
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
const errors = []
let stage = 'start'
try {
  const context = await browser.newContext({
    locale: zh ? 'zh-CN' : 'en',
    colorScheme: zh ? 'dark' : 'light',
    viewport: phone ? { width: 360, height: 800 } : { width: 1440, height: 960 },
    hasTouch: phone,
    timezoneId: zh ? 'Asia/Shanghai' : 'America/Chicago',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  page.on('console', (m) => {
    if (m.type() === 'error')
      errors.push(
        m
          .text()
          .split(' ')
          .slice(0, 4)
          .join(' ')
          .replace(/https?:.*/, '[url]'),
      )
  })
  page.on('response', (r) => {
    if (r.status() >= 400)
      console.log(
        lang,
        r.status(),
        r.request().resourceType(),
        new URL(r.url()).pathname.split('/').slice(0, 3).join('/').slice(0, 40),
      )
  })
  page.on('requestfailed', (r) => {
    if (r.failure().errorText !== 'net::ERR_ABORTED')
      console.log(lang, 'failed', r.resourceType(), new URL(r.url()).hostname)
  })
  page.on('pageerror', (e) => errors.push(e.name))
  await page.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  )
  const choose = (en, cn) => (zh ? cn : en)
  const button = (en, cn) => page.getByRole('button', { name: choose(en, cn), exact: true })
  const goto = async (path) => {
    stage = path.split('?')[0]
    const r = await page.goto(origin + path)
    assert.equal(r.status(), 200, stage)
    await page.locator('h1').waitFor()
    await page.waitForFunction(
      () => !!document.querySelector('main') && document.activeElement !== document.body,
    )
  }
  const fixture = async (state) =>
    assert((await context.request.get(`${origin}/fixture?state=${state}`)).ok())
  async function shot(name) {
    stage = name
    await page.evaluate(async () => {
      await document.fonts.ready
      // Audit the settled state, after the dialog and its backdrop have faded in.
      await Promise.allSettled(
        document
          .getAnimations()
          .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
          .map((a) => a.finished),
      )
    })
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth), name)
    if (!(await page.evaluate(() => !!window.axe)))
      await page.addScriptTag({ path: resolve('node_modules/axe-core/axe.min.js') })
    const issues = await page.evaluate(async () =>
      (await window.axe.run()).violations
        .filter((v) => ['serious', 'critical'].includes(v.impact))
        .map((v) => [v.id, v.nodes.map((n) => n.target)]),
    )
    if (issues.length) errors.push([name, issues])
    if (process.env.SHOT_DIR)
      await page.screenshot({
        path: resolve(
          process.env.SHOT_DIR,
          `${name}-${lang}-${zh ? 'dark' : 'light'}-${phone ? 'phone' : 'desktop'}.png`,
        ),
        fullPage: !phone,
        animations: 'disabled',
      })
    console.log(lang, name)
  }
  await goto('/')
  assert.equal(new URL(page.url()).pathname, '/setup')
  await shot('setup-empty')
  await page.keyboard.press('Tab')
  assert(await page.locator('[name=email]:focus-visible').count())
  await page.locator('[name=email]').fill('admin@example.org')
  await page.locator('[name=password]').fill(password)
  await page.locator('form').evaluate((f) => {
    f.requestSubmit()
    f.requestSubmit()
  })
  await page.waitForURL(`${origin}/`)
  await button('Skip for now', '暂时跳过').waitFor()
  await shot('home-disconnected')
  await button('Skip for now', '暂时跳过').click()
  await page.locator('.station[href="/connect"]').click()
  if (phone) {
    await page.getByText(choose('Show QR code', '显示二维码'), { exact: true }).waitFor()
    await shot('connect-mobile')
    await page.getByText(choose('Show QR code', '显示二维码'), { exact: true }).click()
  }
  await page.locator('.qr:visible').waitFor()
  await shot('connect-waiting')
  if (!phone && !zh) {
    for (const state of ['expired-code', 'invalid-code']) {
      await fixture(state)
      await page.getByText('Having trouble?', { exact: true }).click()
      await page.getByText('Enter a code instead', { exact: true }).click()
      await page.locator('#field-2').fill('fixture')
      await button('Finish', '完成连接').click()
      const retry = button(state === 'expired-code' ? 'Get a new link' : 'Retry', '重试')
      await retry.waitFor()
      await shot(state === 'expired-code' ? 'connect-expired' : 'connect-failed')
      await retry.click()
      await page.locator('.qr:visible').waitFor()
    }
  }
  await fixture('approved')
  await page.locator('main a[href="/apps"]').waitFor()
  await shot('connect-approved')
  await goto('/')
  assert.equal(
    await page.locator('.storage p').innerText(),
    choose('50 GB of 128 GB used', '已用 50 GB，共 128 GB'),
  )
  assert((await page.locator('.storage p').getAttribute('title')).includes('53,687,091,200'))
  await shot('home-choose')
  await button('Skip for now', '暂时跳过').click()
  await goto('/apps')
  await shot('apps-list')
  await goto('/apps/gemini')
  await shot('guide-gemini')
  const redirect_uri = `${origin}/callback`,
    resource = `${origin}/mcp`
  const client = await context.request.post(`${origin}/api/auth/oauth2/register`, {
    data: {
      client_name: 'Gemini',
      redirect_uris: [redirect_uri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
  })
  assert.equal(client.status(), 201)
  const { client_id } = await client.json(),
    verifier = randomBytes(32).toString('base64url')
  const params = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri,
    scope: 'drive.read offline_access',
    state: 'fixture',
    resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'consent',
  })
  await page.route(`${origin}/callback**`, (r) => r.fulfill({ body: 'OK' }))
  await goto(`/api/auth/oauth2/authorize?${params}`)
  await button('Allow', '允许').waitFor()
  await shot('consent-request')
  await button('Allow', '允许').click()
  await page.waitForURL(`${origin}/callback**`)
  const code = new URL(page.url()).searchParams.get('code')
  assert(code)
  const auth = await fetch(`${origin}/api/auth/oauth2/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id,
      redirect_uri,
      resource,
      code_verifier: verifier,
      code,
    }),
  })
  assert.equal(auth.status, 200, `Token exchange HTTP ${auth.status}`)
  const { access_token } = await auth.json()
  await goto('/apps/gemini')
  if (phone) for (let i = 0; i < 3; i++) await button('Next', '下一步').click()
  await button('Check connection', '检查连接').click()
  await page.getByText(choose('Waiting for Gemini', '正在等待 Gemini')).waitFor()
  const mcp = await context.request.post(resource, {
    headers: {
      authorization: `Bearer ${access_token}`,
      accept: 'application/json, text/event-stream',
    },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  assert.equal(mcp.status(), 200, `MCP HTTP ${mcp.status()}`)
  await page.getByText(choose('Gemini is connected', '已连接 Gemini')).waitFor()
  await shot('guide-connected')
  await goto('/apps')
  await page.getByText(choose('Name not verified', '名称未经验证')).waitFor()
  await page.getByText(choose('Last used just now', '上次使用：刚刚')).waitFor()
  await shot('apps-connected')
  await goto('/transfers')
  await shot('transfers-empty')
  await fixture('seed')
  await goto('/transfers')
  await page.getByText('Photos.zip').waitFor()
  const menuItem = (en, cn) => page.getByRole('menuitem', { name: choose(en, cn), exact: true })
  const aligned = async () => {
    const bars = await page.locator('.transfer .thin').evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, width } = node.getBoundingClientRect()
        return [x, width]
      }),
    )
    assert.equal(bars.length, 4)
    assert(bars.every(([x, width]) => x === bars[0][0] && width === bars[0][1]))
    if (!phone) assert.equal(bars[0][1], 360)
  }
  await aligned()
  await page
    .locator('.progress small')
    .filter({ hasText: choose('3.3 GB of 5 GB', '已传输 3.3 GB，共 5 GB') })
    .waitFor()
  await page.locator('.progress small').filter({ hasText: '1 MB' }).waitFor()
  await page
    .getByText(
      choose(
        'Quark couldn’t finish this transfer. Try again later.',
        '夸克未能完成传输，请稍后重试。',
      ),
    )
    .waitFor()
  await button('Resume', '续传').waitFor()
  await shot('transfers-active')
  const music = button('Actions for Music.zip', 'Music.zip 的操作')
  const before = await music.boundingBox()
  assert(before.height >= 40 && before.width >= 40)
  await music.press('Enter')
  await menuItem('Remove record', '移除记录').waitFor()
  assert.deepEqual(
    await page
      .locator('.transfer')
      .filter({ hasText: 'Music.zip' })
      .locator('.more-actions')
      .boundingBox(),
    before,
  )
  await shot('transfers-menu')
  await menuItem('Remove record', '移除记录').click()
  await page.getByRole('dialog').waitFor()
  await shot('transfers-confirm')
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await page.locator('.transfer button:focus').waitFor()
  await button('Failed', '失败').click()
  assert.equal(await page.locator('.transfer').count(), 1)
  await button('Active', '进行中').click()
  const report = page.locator('.transfer').filter({ hasText: 'Report.pdf' })
  const more = button('Actions for Report.pdf', 'Report.pdf 的操作')
  await more.click()
  await menuItem('Cancel transfer', '取消传输').click()
  await fixture('race')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: choose('Cancel transfer', '取消传输'), exact: true })
    .click()
  await report.getByText(choose('Saving', '正在保存'), { exact: true }).waitFor()
  assert.equal(await more.count(), 0)
  assert.equal(await page.locator('[role=alert]').count(), 0)
  await shot('transfers-saving')
  await fixture('interrupt')
  await goto('/transfers')
  await report.locator('code').waitFor()
  if (phone) await report.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await shot('transfers-interrupted')
  await fixture('lock')
  await more.click()
  assert.equal(await menuItem('Cancel transfer', '取消传输').count(), 0)
  await menuItem('Remove record', '移除记录').click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: choose('Remove record', '移除记录') })
    .click()
  await page.getByRole('link', { name: choose('View transfer', '查看传输') }).click()
  await report.locator('code').waitFor()
  assert.equal(await page.locator('.transfer').count(), 1)
  await goto('/')
  await shot('home-prompts')
  await button('Skip for now', '暂时跳过').click()
  await aligned()
  await shot('home-ready')
  await button('Resume', '续传').click()
  await page
    .getByText(
      choose(
        'Resume this transfer with the Python tool on the original device.',
        '请在原设备上使用 Python 工具续传。',
      ),
    )
    .waitFor()
  await fixture('expired')
  await goto('/settings/quark')
  await goto('/')
  await page.locator('.station-line [data-state=broken]').first().waitFor()
  await shot('home-expired')
  await page.locator('.station[href="/connect"]').click()
  if (phone) await page.getByText(choose('Show QR code', '显示二维码'), { exact: true }).click()
  await page.locator('.qr:visible').waitFor()
  await fixture('approved')
  await page.locator('main a[href="/apps"]').waitFor()
  for (const path of ['general', 'quark', 'advanced', 'security']) {
    await goto(`/settings/${path}`)
    await shot(`settings-${path}`)
    if (path === 'quark') {
      const renew = button('Renew now', '立即续期')
      const revocation = button('Revoke access', '撤销授权')
      await revocation.click()
      const dialog = page.getByRole('dialog')
      assert(
        await dialog
          .getByRole('button', { name: choose('Revoke access', '撤销授权') })
          .isDisabled(),
      )
      await dialog.locator('input').fill('Alex')
      await shot('settings-revoke')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await renew.click()
      await button('Renewing', '正在续期').waitFor()
      await page.getByText(choose('Connection renewed.', '连接已续期。')).waitFor()
      assert(!(await page.locator('main').innerText()).includes(' UTC'))
      await renew.click()
      await page.getByText(zh ? /请在 \d+ 秒后重试/ : /Try again in \d+ seconds/).waitFor()
      assert(await renew.isDisabled())
      if (phone) await renew.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await shot('settings-limited')
    }
    if (path === 'advanced') {
      const host = page.locator('#host'),
        add = button('Add host', '添加主机')
      assert(await add.isDisabled())
      await host.fill('storage.example.org')
      await add.click()
      await page
        .getByRole('dialog')
        .getByRole('button', { name: choose('Add host', '添加主机') })
        .click()
      await page.locator('#hosts li').waitFor()
      if (phone) await host.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await shot('settings-hosts')
      await page.locator('#hosts li button').click()
      await page
        .getByRole('dialog')
        .getByRole('button', { name: choose('Remove', '移除') })
        .click()
      await page.locator('#hosts li').waitFor({ state: 'hidden' })
      await page.locator('summary').first().click()
      await page.locator('#token-name').fill('Python')
      await shot('settings-token')
      const warning = page
        .locator('label.choice small')
        .filter({ hasText: choose('temporary Quark key', '临时夸克密钥') })
      assert.equal(await warning.evaluate((el) => getComputedStyle(el).fontWeight), '400')
      if (phone) {
        await warning.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await shot('settings-permission')
      }
      await button('Create token', '创建令牌').click()
      await page.getByRole('dialog').waitFor()
      await page.keyboard.press('Escape')
      assert(await page.getByRole('dialog').isVisible())
      await button('I’ve saved it', '已保存').click()
      await page.getByRole('dialog').waitFor({ state: 'hidden' })
    }
  }
  await fixture('pending')
  await fixture('unavailable')
  await goto('/settings/quark')
  await button('Renew now', '立即续期').click()
  const reconnect = page.getByRole('link', { name: choose('Reconnect', '重新连接') })
  await reconnect.waitFor()
  await page.getByText(choose('Connected', '已连接'), { exact: true }).waitFor()
  await reconnect.click()
  await button('Cancel', '取消').click()
  await button('Retry', '重试').waitFor()
  await goto('/')
  await page.locator('.station-line li[data-state=live] a[href="/settings/quark"]').waitFor()
  await fixture('past-expiry')
  await goto('/')
  await page.locator('.station-line [data-state=broken]').first().waitFor()
  await goto('/settings/quark')
  await page.getByRole('link', { name: choose('Reconnect', '重新连接') }).click()
  await page.getByRole('heading', { name: choose('Reconnect', '重新连接'), exact: true }).waitFor()
  if (phone) await page.getByText(choose('Show QR code', '显示二维码'), { exact: true }).click()
  await page.locator('.qr:visible').waitFor()
  await fixture('approved')
  await page.locator('main a[href="/apps"]').waitFor()
  await goto('/settings/security')
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await page.locator('#add-key').fill('Laptop')
  await button('Add passkey', '添加通行密钥').click()
  await page.getByText('Laptop', { exact: true }).waitFor()
  await button('Sign out', '退出登录').click()
  await page.waitForURL(`${origin}/login`)
  await button('Sign in with a passkey', '使用通行密钥登录').waitFor()
  await shot('login-passkey')
  await page.locator('[name=email]').fill('admin@example.org')
  await page.locator('[name=password]').fill(randomBytes(24).toString('hex'))
  await button('Sign in', '登录').click()
  await page.locator('[role=alert]').waitFor()
  assert.equal(await page.locator('[name=email]').inputValue(), 'admin@example.org')
  await button('Sign in with a passkey', '使用通行密钥登录').click()
  await page.waitForURL(`${origin}/`)
  await goto('/settings')
  assert.equal(
    await page.locator('.sections a[data-status=active]').innerText(),
    choose('General', '通用'),
  )
  stage = 'switch locale'
  await page.waitForFunction(() => !!document.querySelector('#locale')?.textContent.trim())
  await page.locator('#locale').click()
  await page.getByRole('option', { name: zh ? 'English' : '简体中文' }).click()
  await page.waitForSelector(zh ? 'html[lang="en"]' : 'html[lang="zh-CN"]')
  stage = 'switch theme'
  await page.waitForFunction(() => !!document.querySelector('#theme')?.textContent.trim())
  await page.locator('#theme').click()
  await page.getByRole('option', { name: zh ? 'Light' : '深色' }).click()
  await page.waitForSelector(zh ? 'html[data-theme=light]' : 'html[data-theme=dark]')
  await page.waitForFunction(() => !!document.querySelector('#theme')?.textContent.trim())
  await page.emulateMedia({ reducedMotion: 'reduce' })
  // A 1440px desktop at 200% zoom lays out at 720 CSS pixels.
  await page.setViewportSize({ width: 720, height: 480 })
  await goto('/')
  await page.locator('.track[data-state="live"]').first().waitFor()
  assert.equal(
    await page
      .locator('.track[data-state="live"] .coil')
      .first()
      .evaluate((coil) => getComputedStyle(coil).animationName),
    'none',
  )
  assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
  await page.setViewportSize(phone ? { width: 1440, height: 960 } : { width: 360, height: 800 })
  for (const path of [
    '/',
    '/transfers',
    '/apps',
    '/apps/gemini-cli',
    '/settings/security',
    '/settings/advanced',
  ]) {
    await goto(path)
    assert.equal(await page.locator('html').getAttribute('lang'), zh ? 'en' : 'zh-CN')
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth), path)
  }
  if (zh) {
    stage = 'reference'
    // Scalar collapses the operation index into a drawer on narrow screens.
    await page.setViewportSize({ width: 1440, height: 960 })
    await page.goto(`${origin}/reference`)
    await page.locator('#app').getByText('Connection status', { exact: true }).first().waitFor()
  }
  assert.deepEqual(errors, [])
} catch (e) {
  console.error(
    lang,
    stage,
    e.name,
    String(e.message)
      .split('\n')[0]
      .replace(/https?:.*/, '[url]'),
    JSON.stringify(errors).slice(0, 900),
  )
  process.exitCode = 1
} finally {
  await browser.close()
  await server.close()
}

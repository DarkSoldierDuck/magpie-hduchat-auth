import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { openBrowser } from '../lib/browser.mjs'
import { submitSchoolLogin, waitForApplication } from '../lib/browser-login.mjs'

// Local fixture: synthetic values only, no school account or credential is used.
test('one isolated browser fills a form without id/name and follows navigation', { timeout: 60000 }, async t => {
  let browser
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<!doctype html>
      <div class="hidden-box"><input><input type="password"></div>
      <label class="ix-checkbox"><input type="checkbox" id="agree" style="opacity:0"></label>
      <input id="account" placeholder="请输入账号"><input type="password" id="password" placeholder="请输入密码">
      <button id="login" type="submit" disabled onclick="document.body.dataset.done='yes';return false">登录</button>
      <script>
        const sync = () => {
          const ready = document.querySelector('#account').value && document.querySelector('#password').value && document.querySelector('#agree').checked;
          document.querySelector('#login').disabled = !ready;
        };
        document.querySelector('#agree').addEventListener('change', () => setTimeout(sync, 80));
        document.querySelector('#account').addEventListener('input', () => setTimeout(sync, 80));
        document.querySelector('#password').addEventListener('input', () => setTimeout(sync, 80));
      </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  try {
    browser = await openBrowser({ options: { loginUrl: `http://127.0.0.1:${server.address().port}/` }, headless: true })
    const initialSocket = browser.cdp.socketUrl
    await submitSchoolLogin(browser, { username: 'test-only', password: 'not-a-real-password' })
    await new Promise(resolve => setTimeout(resolve, 500))
    const page = await browser.cdp.send('Runtime.evaluate', { expression: `({user:document.querySelector('#account').value,done:document.body.dataset.done})`, returnByValue: true })
    assert.equal(page.result.value.user, 'test-only')
    assert.equal(page.result.value.done, 'yes')
    await browser.follow(`http://127.0.0.1:${server.address().port}/next`)
    await browser.cdp.send('Page.navigate', { url: `http://localhost:${server.address().port}/chat/test-application-code` })
    await browser.cdp.send('Network.setCookie', { name: 'sdp_app_session-443', value: 'synthetic-session', url: `http://localhost:${server.address().port}/` })
    const credential = await waitForApplication(browser, { appPath: '/chat', timeoutMs: 5000 })
    assert.equal(credential.appCode, 'test-application-code')
    assert.equal(credential.session, 'synthetic-session')
    assert.ok(browser.cdp.socketUrl)
    assert.ok(initialSocket)
  } finally { await browser?.cleanup() }
})

const loginFormHtml = `<div class="hidden-box"><input><input type="password"></div>
  <label class="ix-checkbox"><input type="checkbox" id="agree" style="opacity:0"></label>
  <input id="account" placeholder="请输入账号"><input type="password" id="password" placeholder="请输入密码">
  <button id="login" type="button" onclick="fetch('/submitted');return false">登录</button>`

test('aTrust portal auto-redirect is awaited and refreshed before submitting the form', { timeout: 30000 }, async t => {
  let portalHits = 0
  let submitHits = 0
  const server = createServer((req, res) => {
    if (req.url === '/submitted') { submitHits++; res.end('ok'); return }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (req.url === '/portal/') {
      portalHits++
      if (portalHits === 1) { res.end(loginFormHtml); return }
      res.end(`<!doctype html><script>
        document.cookie = 'sdp_app_session-443=synthetic-auto-session; path=/';
        location.replace('/chat/auto-app-code');
      </script>`)
      return
    }
    if (req.url === '/chat/auto-app-code') {
      res.end(`<!doctype html><script>window.app_code = 'auto-app-code'</script><body>已进入应用</body>`)
      return
    }
    res.statusCode = 404; res.end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise(resolve => server.close(resolve)))
  let browser
  try {
    browser = await openBrowser({ options: { loginUrl: `${base}/portal/`, portalUrl: base } })
    await submitSchoolLogin(browser, { username: 'test-only', password: 'not-a-real-password' }, { ssoGraceMs: 5000, ssoReloadMs: 400 })
    const credential = await waitForApplication(browser, { appPath: '/chat', timeoutMs: 5000, failOnCaptcha: true, portalReloadMs: 400 })
    assert.equal(credential.appCode, 'auto-app-code')
    assert.equal(credential.session, 'synthetic-auto-session')
    assert.ok(portalHits >= 2)
    assert.equal(submitHits, 0)
  } finally { await browser?.cleanup() }
})

test('waitForApplication refreshes a portal login page until aTrust auto-redirects', { timeout: 30000 }, async t => {
  let portalHits = 0
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (req.url === '/portal/wait/') {
      portalHits++
      if (portalHits <= 2) { res.end(loginFormHtml); return }
      res.end(`<!doctype html><script>
        document.cookie = 'sdp_app_session-443=synthetic-waited-session; path=/';
        location.replace('/chat/waited-app-code');
      </script>`)
      return
    }
    if (req.url === '/chat/waited-app-code') {
      res.end(`<!doctype html><script>window.app_code = 'waited-app-code'</script><body>已进入应用</body>`)
      return
    }
    res.statusCode = 404; res.end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise(resolve => server.close(resolve)))
  let browser
  try {
    browser = await openBrowser({ options: { loginUrl: `${base}/portal/wait/`, portalUrl: base } })
    const credential = await waitForApplication(browser, { appPath: '/chat', timeoutMs: 12000, failOnCaptcha: true, portalReloadMs: 400 })
    assert.equal(credential.appCode, 'waited-app-code')
    assert.equal(credential.session, 'synthetic-waited-session')
    assert.ok(portalHits >= 3)
  } finally { await browser?.cleanup() }
})

test('a real captcha prompt still fails fast with the manual-login fallback', { timeout: 30000 }, async t => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><div class="captcha" style="width:20px;height:20px">图形校验码</div>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise(resolve => server.close(resolve)))
  let browser
  try {
    browser = await openBrowser({ options: { loginUrl: `${base}/portal/captcha/`, portalUrl: base } })
    await assert.rejects(
      waitForApplication(browser, { appPath: '/chat', timeoutMs: 5000, failOnCaptcha: true, portalReloadMs: 400 }),
      error => error?.fatal === true && error.message.includes('浏览器手动登录'),
    )
  } finally { await browser?.cleanup() }
})

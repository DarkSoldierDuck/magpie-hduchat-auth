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
    browser = await openBrowser({ options: { loginUrl: `http://127.0.0.1:${server.address().port}/` } })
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

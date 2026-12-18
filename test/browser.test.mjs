import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { openBrowser } from '../lib/browser.mjs'
import { submitSchoolLogin } from '../lib/browser-login.mjs'

// Local fixture: synthetic values only, no school account or credential is used.
test('one isolated browser fills a form without id/name and follows navigation', { timeout: 60000 }, async t => {
  let browser
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><input id="account" placeholder="请输入账号"><input type="password" placeholder="请输入密码"><input type="checkbox" id="agree"><button id="login" onclick="document.body.dataset.done='yes'">登录</button>`)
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
    assert.ok(browser.cdp.socketUrl)
    assert.ok(initialSocket)
  } finally { await browser?.cleanup() }
})

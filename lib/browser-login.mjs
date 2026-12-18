const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
import { loginLog } from './browser.mjs'
import { safeError as safeLogMessage } from './sanitize.mjs'

export function getApplicationCredentials(cookies) {
  const session = cookies.find(c => c.name === 'sdp_app_session-443')?.value
    || cookies.find(c => c.name === 'sdp_app_session-legacy-443')?.value
  return session ? { session } : null
}

async function inspect(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result?.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '浏览器执行上下文失效'
    loginLog({ stage: 'inspect-exception', detail })
    throw new Error('登录页面脚本执行失败：' + detail)
  }
  return result?.result?.value
}

// Works with React-style controlled inputs as well as ordinary HTML forms.
function setField(cdp, selector, value) {
  const expression = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || !el.offsetWidth || !el.offsetHeight) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    el.focus(); setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value.length === ${value.length};
  })()`
  return inspect(cdp, expression)
}

async function loginPage(cdp) {
  return inspect(cdp, `(() => {
    const inputs = [...document.querySelectorAll('input')];
    const user = inputs.find(el => ['text','tel'].includes(el.type) && el.placeholder === '请输入账号' && !el.disabled && el.offsetHeight);
    const pass = inputs.find(el => el.getAttribute('type') === 'password' && el.placeholder === '请输入密码' && !el.disabled && el.offsetHeight);
    const select = el => el ? el.id ? '#' + CSS.escape(el.id) : el.name ? 'input[name="' + CSS.escape(el.name) + '"]' : el.placeholder ? 'input[placeholder="' + CSS.escape(el.placeholder) + '"]' : null : null;
    const button = [...document.querySelectorAll('button,input[type=submit]')].find(el => ['登录','登 录'].includes((el.innerText || el.value || '').trim()));
    const checkbox = document.querySelector('input[type=checkbox]');
    return { url: location.href, ready: document.readyState, user: select(user), pass: select(pass),
      canSubmit: !!button && !button.disabled, agreed: !checkbox || checkbox.checked,
      checkbox: !!checkbox, error: document.body ? document.body.innerText.slice(0, 2000) : '' };
  })()`)
}

/** Submit the ordinary school login form. Captcha or MFA is never bypassed. */
export async function submitSchoolLogin(browser, inputs, { signal } = {}) {
  if (typeof inputs?.username !== 'string' || typeof inputs?.password !== 'string') throw new Error('请在 Magpie 登录表单中输入学校上网账号和密码。')
  const username = inputs.username.trim()
  const password = inputs.password
  inputs = undefined
  const deadline = Date.now() + 60000
  let waited = 0
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('登录已取消。')
    const page = await loginPage(browser.cdp)
    if (page?.url?.includes('hduchat.hziee.edu.cn/chat')) return
    if (page?.ready === 'complete' && !page.user && !page.pass) {
      await sleep(1000); continue
    }
    if (page?.user && page?.pass) {
      if (page.checkbox && !page.agreed) await inspect(browser.cdp, `(() => { const el = document.querySelector('input[type=checkbox]'); el.click(); return true })()`)
      if (!await setField(browser.cdp, page.user, username)) throw new Error('学校账号输入框未能填写，请改用手动浏览器登录。')
      if (!await setField(browser.cdp, page.pass, password)) throw new Error('学校密码输入框未能填写，请改用手动浏览器登录。')
      const ready = await loginPage(browser.cdp)
      if (!ready.agreed) throw new Error('请先同意学校页面的用户协议，或使用手动浏览器登录。')
      if (!ready.canSubmit) throw new Error('登录按钮不可用，请改用手动浏览器登录。')
      await inspect(browser.cdp, `(() => {
        const el = [...document.querySelectorAll('button,input[type=submit]')].find(el => ['登录','登 录'].includes((el.innerText || el.value || '').trim()));
        el.click(); return true;
      })()`)
      // Do not resubmit the same credentials in a loop. waitForApplication handles navigation.
      return
    }
    await sleep(700)
    await browser.follow()
  }
  throw new Error('学校登录页加载超时，请确认浏览器能访问学校 VPN。')
}

export async function waitForApplication(browser, { appPath, timeoutMs = 240000, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = '请在临时浏览器中完成学校登录。'
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('登录已取消。')
    try {
      loginLog({ stage: 'poll-start' })
      const result = await inspect(browser.cdp, `(() => {
        const parts = location.pathname.split('/')
        const appCode = window.app_code || (parts[1] === 'chat' ? decodeURIComponent(parts[2] || '') : '')
        return { path: location.pathname, appCode }
      })()`)
      const cookies = await browser.cdp.send('Storage.getCookies')
      const credentials = getApplicationCredentials(cookies.cookies || [])
      loginLog({ stage: 'poll', path: result?.path, hasAppCode: !!result?.appCode, hasSession: !!credentials, cookieNames: (cookies.cookies || []).map(c => c.name).filter(n => n.includes('session')) })
      if (result?.path?.startsWith(appPath) && credentials && result.appCode) return { ...credentials, appCode: result.appCode }
    } catch (e) {
      lastError = e.message
      loginLog({ stage: 'poll-error', message: safeLogMessage(e.message) })
      try { await browser.follow() } catch {
        if (browser.cdp.ws.readyState === WebSocket.CLOSED) throw new Error('登录浏览器已关闭，请重新开始登录。')
      }
    }
    await sleep(700)
  }
  throw new Error('等待登录超时。若学校要求验证码或二次验证，请在临时浏览器中完成。' + (lastError ? ` ${lastError}` : ''))
}

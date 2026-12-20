const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
import { loginLog } from './browser.mjs'
import { safeError as safeLogMessage } from './sanitize.mjs'
import { getAtrustStatus } from './atrust.mjs'

export function getApplicationCredentials(cookies) {
  const session = cookies.find(c => c.name === 'sdp_app_session-443')?.value
    || cookies.find(c => c.name === 'sdp_app_session-legacy-443')?.value
  return session ? { session } : null
}

function matchesAppPath(path, appPath) {
  const base = String(appPath || '/chat').replace(/\/+$/, '') || '/chat'
  return path === base || path.startsWith(base + '/')
}

function isPortalLogin(page, browser) {
  const host = String(page?.host || '')
  const path = String(page?.path || '')
  const portalHost = String(browser?.portalHost || 'vpn.hziee.edu.cn')
  return host === portalHost || /^\/portal(?:\/|$)/.test(path)
}

const CAPTCHA_MESSAGE = '学校要求图形验证码或二次验证，请改用“浏览器手动登录（验证码）”。'

async function reloadPortal(browser, reason) {
  try {
    if (browser.cdp?.ws?.readyState === WebSocket.OPEN) {
      await browser.cdp.send('Page.reload', { ignoreCache: false })
      loginLog({ stage: 'portal-reload', mode: 'reload', reason })
      return true
    }
  } catch (error) {
    loginLog({ stage: 'portal-reload-error', mode: 'reload', message: safeLogMessage(error?.message || error) })
  }
  const fallback = browser.loginUrl
  if (fallback) {
    try {
      await browser.follow(fallback)
      loginLog({ stage: 'portal-reload', mode: 'navigate', reason })
      return true
    } catch (error) {
      loginLog({ stage: 'portal-reload-error', mode: 'navigate', message: safeLogMessage(error?.message || error) })
    }
  }
  return false
}

async function appSession(browser, page) {
  if (!page?.path || !matchesAppPath(page.path, '/chat')) return null
  const cookies = await browser.cdp.send('Storage.getCookies').catch(() => ({ cookies: [] }))
  return getApplicationCredentials(cookies.cookies || [])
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

// Works with React/Vue controlled inputs as well as ordinary HTML forms.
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

const CLICK_AGREEMENT = `(() => {
  const boxes = [...document.querySelectorAll('input[type=checkbox]')].filter(el => !el.disabled && !el.closest('.hidden-box'));
  const box = boxes[0] || null;
  if (!box || box.checked) return true;
  const label = box.closest('label') || document.querySelector('label.ix-checkbox');
  if (label) label.click();
  if (!box.checked) box.click();
  if (!box.checked) box.dispatchEvent(new Event('change', { bubbles: true }));
  return box.checked;
})()`

const CLICK_LOGIN = `(() => {
  const buttons = [...document.querySelectorAll('button,input[type=submit]')]
    .filter(el => el.offsetWidth && el.offsetHeight && !el.closest('.hidden-box'));
  const button = buttons.find(el => ['登录', '登 录'].includes((el.innerText || el.value || '').trim()));
  if (!button || button.disabled) return false;
  button.click(); return true;
})()`

async function loginPage(cdp) {
  return inspect(cdp, `(() => {
    const visible = el => !el.disabled && el.offsetWidth && el.offsetHeight && !el.closest('.hidden-box');
    const inputs = [...document.querySelectorAll('input')].filter(visible);
    const user = inputs.find(el => ['text','tel'].includes(el.type) && el.placeholder === '请输入账号')
      || inputs.find(el => ['username','account','userAccount'].includes(el.name) || el.id === 'account');
    const pass = inputs.find(el => el.type === 'password' && el.placeholder === '请输入密码')
      || inputs.find(el => el.type === 'password' && el.id === 'password')
      || inputs.find(el => el.type === 'password');
    const select = el => el ? el.id ? '#' + CSS.escape(el.id) : el.name ? 'input[name="' + CSS.escape(el.name) + '"]' : el.placeholder ? 'input[placeholder="' + CSS.escape(el.placeholder) + '"]' : null : null;
    const boxes = [...document.querySelectorAll('input[type=checkbox]')].filter(visible);
    const checkbox = boxes[0] || null;
    const buttons = [...document.querySelectorAll('button,input[type=submit]')]
      .filter(el => el.offsetWidth && el.offsetHeight && !el.closest('.hidden-box'));
    const button = buttons.find(el => ['登录','登 录'].includes((el.innerText || el.value || '').trim()));
    const errors = [...document.querySelectorAll('[class*="error" i],[class*="toast" i],[role="alert"]')]
      .filter(el => el.offsetWidth && el.offsetHeight)
      .map(el => (el.innerText || '').trim()).filter(Boolean);
    const captcha = (() => {
      const text = document.body?.innerText || '';
      if (/图形校验码|图形验证码|请依次点击|依次点击|滑块验证|请完成验证|动态口令|二次验证|MFA/.test(text)) return true;
      return [...document.querySelectorAll('[class*="captcha" i],[class*="graphcode" i],img[src*="graphcode" i],[class*="geetest" i]')]
        .some(el => el.offsetWidth && el.offsetHeight);
    })();
    const parts = location.pathname.split('/');
    return { url: location.href, host: location.hostname, path: location.pathname,
      appCode: window.app_code || (parts[1] === 'chat' ? decodeURIComponent(parts[2] || '') : ''),
      ready: document.readyState, user: select(user), pass: select(pass),
      userFilled: !!user?.value, passFilled: !!pass?.value,
      canSubmit: !!button && !button.disabled, disabled: !!button?.disabled,
      interacting: !!(document.activeElement?.matches?.('input,textarea,select')),
      agreed: !checkbox || checkbox.checked, checkbox: !!checkbox, captcha,
      error: errors.join(' ').slice(0, 300) };
  })()`)
}

/** Submit the ordinary school login form. Captcha or MFA is never bypassed. */
export async function submitSchoolLogin(browser, inputs, { signal, ssoGraceMs, ssoReloadMs } = {}) {
  if (typeof inputs?.username !== 'string' || typeof inputs?.password !== 'string') throw new Error('请在 Magpie 登录表单中输入学校上网账号和密码。')
  const username = inputs.username.trim()
  const password = inputs.password
  inputs = undefined
  const atrust = await getAtrustStatus().catch(() => null)
  if (atrust) loginLog({ stage: 'atrust-status', installed: atrust.installed, serviceRunning: atrust.serviceRunning, connected: atrust.connected, adapterStatus: atrust.adapterStatus })
  const portalGraceMs = Number.isFinite(ssoGraceMs)
    ? Math.max(0, ssoGraceMs)
    : atrust?.connected ? 25000 : atrust?.installed ? 12000 : 8000
  const portalReloadMs = Number.isFinite(ssoReloadMs) ? Math.max(300, ssoReloadMs) : 7000
  const deadline = Date.now() + 60000
  let page = null
  let lastState = ''
  let formSince = 0
  let lastReloadAt = 0
  let fallbackLogged = false
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('登录已取消。')
    try { await browser.follow() } catch (error) { loginLog({ stage: 'follow-error', message: safeLogMessage(error?.message || error) }) }
    try { page = await loginPage(browser.cdp) } catch (error) {
      if (browser.cdp.ws.readyState === WebSocket.CLOSED) throw new Error('登录浏览器已关闭，请重新开始登录。')
      loginLog({ stage: 'login-page-error', message: safeLogMessage(error?.message || error) })
      await sleep(700); continue
    }
    if (await appSession(browser, page)) return
    const state = JSON.stringify([page.host, page.path, !!page.user, !!page.pass, page.agreed, page.canSubmit, page.error])
    if (state !== lastState) {
      lastState = state
      loginLog({ stage: 'login-page', host: page.host, path: page.path, hasUser: !!page.user, hasPass: !!page.pass, agreed: page.agreed, canSubmit: page.canSubmit, error: page.error || undefined })
    }
    if (page.user && page.pass && page.captcha) {
      loginLog({ stage: 'captcha-required', path: page.path })
      throw Object.assign(new Error(CAPTCHA_MESSAGE), { fatal: true })
    }
    if (page.user && page.pass) {
      if (isPortalLogin(page, browser) && portalGraceMs > 0) {
        if (!formSince) {
          formSince = Date.now()
          lastReloadAt = formSince
          loginLog({ stage: 'portal-sso-wait', path: page.path, graceMs: portalGraceMs, reloadMs: portalReloadMs, atrustConnected: !!atrust?.connected })
        }
        if (Date.now() - formSince < portalGraceMs) {
          if (Date.now() - lastReloadAt >= portalReloadMs) {
            await reloadPortal(browser, 'sso-grace')
            lastReloadAt = Date.now()
            await sleep(800)
          } else {
            await sleep(700)
          }
          continue
        }
        if (!fallbackLogged) {
          fallbackLogged = true
          loginLog({ stage: 'portal-sso-fallback', path: page.path, waitedMs: Date.now() - formSince })
        }
      }
      break
    }
    await sleep(700)
  }
  if (!page?.user || !page?.pass) {
    const where = page?.host ? `（当前页面：${page.host}${page.path || ''}）` : ''
    const hint = atrust?.installed && !atrust.connected ? ' aTrust 虚拟网卡当前未连接；重新发起登录时插件会用已保存的账号密码自动连接 aTrust 桌面端，如未成功请在 aTrust 桌面端手动完成验证。' : ''
    throw new Error('学校登录页加载超时，请确认浏览器能访问学校 VPN。' + where + hint)
  }

  if (!page.agreed) {
    await inspect(browser.cdp, CLICK_AGREEMENT)
    for (let i = 0; i < 8 && !page.agreed; i++) {
      await sleep(250)
      page = await loginPage(browser.cdp)
    }
  }
  if (!page.agreed) throw new Error('请先同意学校页面的用户协议，或使用手动浏览器登录。')

  if (!await setField(browser.cdp, page.user, username)) throw new Error('学校账号输入框未能填写，请改用手动浏览器登录。')
  if (!await setField(browser.cdp, page.pass, password)) throw new Error('学校密码输入框未能填写，请改用手动浏览器登录。')

  const readyDeadline = Date.now() + 5000
  do {
    page = await loginPage(browser.cdp)
    if (page.user && page.pass) {
      if (!page.userFilled && !await setField(browser.cdp, page.user, username)) throw new Error('学校账号输入框未能填写，请改用手动浏览器登录。')
      if (!page.passFilled && !await setField(browser.cdp, page.pass, password)) throw new Error('学校密码输入框未能填写，请改用手动浏览器登录。')
    }
    if (!page.agreed) await inspect(browser.cdp, CLICK_AGREEMENT)
    if (page.agreed && page.canSubmit && page.userFilled && page.passFilled) break
    await sleep(250)
  } while (Date.now() < readyDeadline)

  if (!page.agreed) throw new Error('请先同意学校页面的用户协议，或使用手动浏览器登录。')
  if (!page.canSubmit) {
    const detail = page.error ? `：${page.error}` : ''
    throw new Error('登录按钮不可用' + detail + '，请改用手动浏览器登录。')
  }
  // Submit once; waitForApplication observes the navigation and sign-in result.
  if (!await inspect(browser.cdp, CLICK_LOGIN)) throw new Error('登录按钮不可用，请改用手动浏览器登录。')
  loginLog({ stage: 'login-submitted', host: page.host, path: page.path })
}

export async function waitForApplication(browser, { appPath, timeoutMs = 240000, signal, failOnCaptcha = false, portalReloadMs = 7000 } = {}) {
  const deadline = Date.now() + timeoutMs
  const reloadInterval = Number.isFinite(portalReloadMs) ? Math.max(300, portalReloadMs) : 7000
  let lastError = '请在临时浏览器中完成学校登录。'
  let lastPath = ''
  let portalPath = ''
  let lastReloadAt = 0
  let reloadCount = 0
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('登录已取消。')
    try { await browser.follow() } catch (error) { loginLog({ stage: 'follow-error', message: safeLogMessage(error?.message || error) }) }
    try {
      loginLog({ stage: 'poll-start' })
      const result = await inspect(browser.cdp, `(() => {
        const parts = location.pathname.split('/')
        const appCode = window.app_code || (parts[1] === 'chat' ? decodeURIComponent(parts[2] || '') : '')
        const text = document.body?.innerText || ''
        const visible = el => el.offsetWidth && el.offsetHeight;
        const captcha = /图形校验码|图形验证码|请依次点击|依次点击|滑块验证|请完成验证|动态口令|二次验证|MFA/.test(text)
          || [...document.querySelectorAll('[class*="captcha" i],[class*="graphcode" i],img[src*="graphcode" i],[class*="geetest" i]')]
            .some(visible)
        const inputs = [...document.querySelectorAll('input')].filter(visible)
        const user = inputs.find(el => ['text','tel'].includes(el.type) && el.placeholder === '请输入账号')
          || inputs.find(el => ['username','account','userAccount'].includes(el.name) || el.id === 'account')
        const pass = inputs.find(el => el.type === 'password')
        return { host: location.hostname, path: location.pathname, appCode, captcha,
          userFilled: !!user?.value, passFilled: !!pass?.value,
          interacting: !!(document.activeElement?.matches?.('input,textarea,select')) }
      })()`)
      if (result?.path) lastPath = result.path
      const cookieResult = await browser.cdp.send('Storage.getCookies')
      const cookies = cookieResult.cookies || []
      const credentials = getApplicationCredentials(cookies)
      const onApp = !!result?.path && matchesAppPath(result.path, appPath) && !!credentials && !!result?.appCode
      loginLog({ stage: 'poll', path: result?.path, hasAppCode: !!result?.appCode, hasSession: !!credentials, captcha: !!result?.captcha, onPortal: isPortalLogin(result, browser), reloads: reloadCount, cookieNames: cookies.map(c => c.name).filter(n => n.includes('session')) })
      if (onApp) return { ...credentials, appCode: result.appCode }
      if (result?.captcha && failOnCaptcha) {
        loginLog({ stage: 'captcha-required', path: lastPath })
        throw Object.assign(new Error(CAPTCHA_MESSAGE), { fatal: true })
      }
      if (isPortalLogin(result, browser)) {
        if (result.path !== portalPath) {
          portalPath = result.path
          lastReloadAt = Date.now()
          loginLog({ stage: 'portal-wait', path: result.path, reloadMs: reloadInterval })
        }
        const userBusy = !failOnCaptcha && (result?.interacting || result?.userFilled || result?.passFilled)
        if (!result?.captcha && !userBusy && Date.now() - lastReloadAt >= reloadInterval) {
          reloadCount++
          await reloadPortal(browser, 'wait-for-application')
          lastReloadAt = Date.now()
          await sleep(800)
          continue
        }
      } else {
        portalPath = ''
      }
    } catch (e) {
      if (e?.fatal) throw e
      lastError = e.message
      loginLog({ stage: 'poll-error', message: safeLogMessage(e.message) })
      if (browser.cdp.ws.readyState === WebSocket.CLOSED) throw new Error('登录浏览器已关闭，请重新开始登录。')
    }
    await sleep(700)
  }
  throw new Error('等待登录超时。若学校要求验证码或二次验证，请在临时浏览器中完成。' + (lastPath ? `（当前页面：${lastPath}）` : '') + (lastError ? ` ${lastError}` : ''))
}
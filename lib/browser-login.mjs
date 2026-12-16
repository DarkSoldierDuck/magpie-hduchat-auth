const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function getApplicationCredentials(cookies) {
  const session = cookies.find(c => c.name === 'sdp_app_session-443')?.value
    || cookies.find(c => c.name === 'sdp_app_session-legacy-443')?.value
  return session ? { session } : null
}

async function inspect(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return result?.result?.value
}

async function fill(cdp, element, value) {
  await cdp.send('Runtime.evaluate', {
    expression: `(() => { const el = document.querySelector(${JSON.stringify(element)}); el.focus(); el.click(); return true })()`, returnByValue: true,
  })
  const r = await inspect(cdp, `(() => { const el = document.querySelector(${JSON.stringify(element)}); return { x: el.getBoundingClientRect().x, y: el.getBoundingClientRect().y, width: el.offsetWidth, height: el.offsetHeight } })()`)
  if (!r) throw new Error('学校登录输入框不可用。')
  const x = r.x + r.width / 2, y = r.y + r.height / 2
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
  await cdp.send('Input.insertText', { text: value })
  await inspect(cdp, `(() => { const el = document.querySelector(${JSON.stringify(element)}); el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); el.blur(); return el.value.length })()`)
}

/** Submit the ordinary school login form. Captcha or MFA is never bypassed. */
export async function submitSchoolLogin(cdp, inputs, { signal } = {}) {
  if (typeof inputs?.username !== 'string' || typeof inputs?.password !== 'string') {
    throw new Error('请在 Magpie 登录表单中输入学校上网账号和密码。')
  }
  const username = inputs.username.trim()
  const password = inputs.password
  inputs = undefined
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('登录已取消。')
    const page = await inspect(cdp, `({
      url: location.href, ready: document.readyState,
      inputs: [...document.querySelectorAll('input')].map(el => ({type:el.type, placeholder:el.placeholder, id:el.id, name:el.name})),
      buttons: [...document.querySelectorAll('button')].map(el => el.textContent.trim()),
    })`)
    if (page?.url?.includes('hduchat.hziee.edu.cn/chat')) return
    const user = page?.inputs?.find(x => x.type === 'text' || x.type === 'tel')
    const pass = page?.inputs?.find(x => x.type === 'password')
    if (user && pass) {
      const userSelector = user.id ? `[id=${JSON.stringify(user.id)}]` : `input[placeholder=${JSON.stringify(user.placeholder)}]`
      const passSelector = pass.id ? `[id=${JSON.stringify(pass.id)}]` : 'input[type=password]'
      await fill(cdp, userSelector, username)
      await fill(cdp, passSelector, password)
      await inspect(cdp, `(() => {
        const box = document.querySelector('input[type=checkbox]');
        if (box && !box.checked) { box.click(); box.dispatchEvent(new Event('change', {bubbles:true})); }
        return { agreed: !box || box.checked, text: document.body.innerText.slice(0, 150) }
      })()`)
      const button = await inspect(cdp, `(() => {
        const el = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '登录');
        if (!el) return null; const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,disabled:el.disabled}
      })()`)
      if (button?.disabled) throw new Error('请先阅读并同意学校页面的《用户协议》，然后重新登录。')
      if (button) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: button.x, y: button.y, button: 'left', clickCount: 1 })
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: button.x, y: button.y, button: 'left', clickCount: 1 })
      }
      return
    }
    await sleep(700)
  }
  throw new Error('学校登录页加载超时。请确认浏览器能访问学校 VPN。')
}

export async function waitForApplication(cdp, { appPath, timeoutMs = 240000, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('登录已取消。')
    try {
      const result = await inspect(cdp, `(() => { const m = document.cookie.match(/(?:^|; )app_code=([^;]+)/); return { path: location.pathname, appCode: window.app_code || (m ? decodeURIComponent(m[1]) : "") } })()`)
      const value = result || {}
      const cookies = await cdp.send('Network.getCookies', { urls: undefined })
      const credentials = getApplicationCredentials(cookies.cookies || [])
      if (value.path?.startsWith(appPath) && credentials) return { ...credentials, appCode: value.appCode }
    } catch {}
    await sleep(700)
  }
  throw new Error('等待登录超时。若学校要求验证码或二次验证，请在浏览器中完成后等待自动接入。')
}

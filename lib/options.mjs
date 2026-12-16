import { join } from 'node:path'
import { homedir } from 'node:os'

export const DEFAULTS = {
  baseUrl: 'https://hduchat.hziee.edu.cn',
  loginUrl: 'https://hduchat.hziee.edu.cn/chat',
  portalUrl: 'https://vpn.hziee.edu.cn',
  shareToken: '',
  modelName: '杭电 AI',
}

export function normalizeOptions(options = {}) {
  const baseUrl = new URL(options.baseUrl || DEFAULTS.baseUrl).origin
  const loginUrl = new URL(options.loginUrl || DEFAULTS.loginUrl, baseUrl)
  const path = loginUrl.pathname
  const appCode = options.appCode || options.shareToken || (path.startsWith('/chat/') ? path.split('/').filter(Boolean).at(-1) : '')
  if (appCode && !/^[A-Za-z0-9_-]{8,128}$/.test(appCode)) throw new Error('应用标识格式无效。')
  return {
    baseUrl, loginUrl: loginUrl.href, appCode,
    modelId: 'hduchat', modelName: options.modelName || DEFAULTS.modelName,
    portalUrl: options.portalUrl || DEFAULTS.portalUrl,
  }
}

export function credentialsDir(env = process.env) {
  const root = env.HDUCHAT_CREDENTIALS_DIR
  if (root) return root
  return join(env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'magpie-hduchat-auth')
}

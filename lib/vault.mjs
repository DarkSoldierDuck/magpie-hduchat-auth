import { mkdir, readFile, writeFile, unlink, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { credentialsDir } from './options.mjs'
import { ProviderError } from './errors.mjs'

// DPAPI CurrentUser: plaintext is passed through stdin, never command-line arguments.
const PS = `
Add-Type -AssemblyName System.Security
$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser
$result=if ($env:HDUCHAT_VAULT_OPERATION -eq 'protect') {[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,$scope)} else {[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,$scope)}
[Console]::Out.Write([Convert]::ToBase64String($result))
`
async function crypt(data, operation) {
  if (process.platform !== 'win32') throw new ProviderError('此版本仅支持 Windows 本机登录。', { status: 400 })
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, HDUCHAT_VAULT_OPERATION: operation },
    })
    const out = []
    p.stdout.on('data', chunk => out.push(chunk))
    p.once('error', reject)
    p.once('close', code => {
      if (code !== 0) return reject(new ProviderError('本机凭据保护失败，请重新登录。', { status: 500 }))
      try { resolve(Buffer.from(Buffer.concat(out).toString().trim(), 'base64')) }
      catch { reject(new ProviderError('本机凭据保护失败，请重新登录。', { status: 500 })) }
    })
    p.stdin.end(data.toString('base64'))
  })
}
const paths = () => ({ dir: credentialsDir(), file: join(credentialsDir(), 'credential.bin') })
export async function saveCredential(value) {
  const { dir, file } = paths()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const encrypted = await crypt(Buffer.from(JSON.stringify(value)), 'protect')
  const temp = file + '.' + process.pid + '.tmp'
  await writeFile(temp, encrypted, { mode: 0o600 })
  await rename(temp, file)
}
export async function loadCredential() {
  try { return JSON.parse((await crypt(await readFile(paths().file), 'unprotect')).toString()) }
  catch { return null }
}
export async function clearCredential() { await unlink(paths().file).catch(() => {}) }

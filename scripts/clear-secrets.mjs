#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { clearAllSecrets, listSecretArtifacts } from '../lib/secrets.mjs'

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const logout = args.has('--logout')

function printList(title, items) {
  console.log(title)
  if (!items.length) { console.log('  (无)'); return }
  for (const item of items) {
    const size = typeof item.bytes === 'number' ? ` (${item.bytes} B)` : ''
    console.log(`  ${item.path || item}${size}`)
  }
}

if (dryRun) {
  const { vault, temp } = await listSecretArtifacts()
  printList('将删除的凭据文件：', vault)
  printList('将删除的临时登录文件：', temp)
  if (logout) console.log('同时将执行：magpie plugin logout hduchat')
  console.log('dry-run：未删除任何文件。')
  process.exit(0)
}

if (logout) {
  console.log('正在退出 Magpie 登录态：magpie plugin logout hduchat')
  const r = spawnSync('magpie', ['plugin', 'logout', 'hduchat'], { stdio: 'inherit', windowsHide: true })
  if (r.error) console.warn('无法执行 magpie CLI，继续清理本机文件：' + (r.error.code || r.error.message))
  else if (r.status !== 0) console.warn('magpie plugin logout 返回非零状态，继续清理本机文件。')
}

const report = await clearAllSecrets()
printList('已删除的本机凭据/密钥文件：', report.removed)
if (report.leftovers.length) {
  printList('仍被占用、未删除的文件：', report.leftovers)
  console.error('清理未完成：请关闭占用这些文件的浏览器/进程后重新运行。')
  process.exit(1)
}
console.log(`完成：已清除 ${report.removed.length} 项本机凭据与临时登录数据。`)
if (!logout) console.log('提示：如需同时移除 Magpie 的账号记录，请运行 `magpie plugin logout hduchat` 或加 `--logout`。')
console.log('边界：Magpie 自己的 request-archive / 对话历史 / usage.jsonl 不在此脚本清理范围，请在 Magpie 中另行清理。')
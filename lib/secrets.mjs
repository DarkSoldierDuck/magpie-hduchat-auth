import { cleanupTempArtifacts, listTempArtifacts } from './browser.mjs'
import { clearCredential, listCredentialArtifacts } from './vault.mjs'

export async function listSecretArtifacts() {
  const [vault, temp] = await Promise.all([listCredentialArtifacts(), listTempArtifacts()])
  return { vault, temp }
}

export async function clearAllSecrets({ session, login } = {}) {
  session?.clearCache?.()
  login?.clear?.()
  const vault = await clearCredential()
  const temp = await cleanupTempArtifacts()
  const removed = [...vault.removed, ...temp.removed]
  const leftovers = [...vault.leftovers, ...temp.leftovers]
  return { ok: leftovers.length === 0, removed, leftovers }
}
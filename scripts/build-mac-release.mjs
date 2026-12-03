import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const directory = process.env.MOYU_SPARKLE_DIRECTORY
const keyFile = process.env.MOYU_SPARKLE_SIGNING_KEY_FILE
if (process.platform !== 'darwin' || process.arch !== 'arm64' || !directory || !keyFile) {
  throw new Error('Use an Apple silicon Mac and set MOYU_SPARKLE_DIRECTORY and MOYU_SPARKLE_SIGNING_KEY_FILE')
}
const version = JSON.parse(readFileSync('package.json', 'utf8')).version
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
if (!/^\d+\.\d+\.\d+$/.test(version) || lock.version !== version || lock.packages[''].version !== version) {
  throw new Error('Use the same stable version in package.json and package-lock.json')
}
const seed = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64')
if (seed.length !== 32) throw new Error('Expected a 32-byte Sparkle signing seed')
const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])
const publicKey = createPublicKey(createPrivateKey({ key: pkcs8, type: 'pkcs8', format: 'der' }))
const scratch = mkdtempSync(join(tmpdir(), 'moyu-sparkle-public-'))
const publicKeyFile = join(scratch, 'public.key')
writeFileSync(publicKeyFile, publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'))
seed.fill(0)
pkcs8.fill(0)
const outputDir = resolve('release', 'mac-v' + version)
const baseName = `moyu-tools-v${version}-mac-arm64`
const zip = join(outputDir, baseName + '.zip')
const dmg = join(outputDir, baseName + '.dmg')
const appcast = join(outputDir, 'moyu-tools-mac-appcast.xml')
const sign = join(resolve(directory), 'bin', 'sign_update')
const signFile = (file, ...args) => execFileSync(sign, ['--ed-key-file', resolve(keyFile), ...args, file], { encoding: 'utf8' })
const buildEnv = { ...process.env, MOYU_SPARKLE_PUBLIC_KEY_FILE: publicKeyFile }
delete buildEnv.MOYU_SPARKLE_TEST_FEED
delete buildEnv.MOYU_SPARKLE_SIGNING_KEY_FILE
try {
  execFileSync('npm', ['run', 'build'], { env: buildEnv, stdio: 'inherit' })
  execFileSync('npx', [
    '--no-install', 'electron-builder', '--mac', 'dmg', 'zip', '--arm64', '--publish', 'never',
    '-c.mac.identity=-', '-c.mac.hardenedRuntime=false', '-c.mac.notarize=false',
    '-c.directories.output=' + outputDir
  ], { env: buildEnv, stdio: 'inherit' })
  const enclosure = signFile(zip).trim()
  if (!/^sparkle:edSignature="[A-Za-z0-9+/=]+" length="\d+"$/.test(enclosure)) {
    throw new Error('Sparkle did not return valid enclosure metadata')
  }
  const url = `https://github.com/Clukay-Fun/moyu-tools/releases/download/v${version}/${baseName}.zip`
  writeFileSync(appcast, `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>摸鱼工具箱 macOS</title>
    <item>
      <title>v${version}</title>
      <sparkle:version>${version}</sparkle:version>
      <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
      <enclosure url="${url}" type="application/octet-stream" ${enclosure}/>
    </item>
  </channel>
</rss>
`)
  console.log(signFile(appcast).trim())
  console.log(signFile(appcast, '--verify').trim())
  for (const name of [dmg, zip, appcast]) {
    const filename = name.split('/').at(-1)
    const checksum = execFileSync('/usr/bin/shasum', ['-a', '256', filename], { cwd: outputDir, encoding: 'utf8' })
    writeFileSync(name + '.sha256', checksum)
  }
  console.log(outputDir)
} finally {
  rmSync(scratch, { recursive: true })
}

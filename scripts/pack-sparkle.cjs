const { execFileSync } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const path = require('node:path')

module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin') return
  const directory = process.env.MOYU_SPARKLE_DIRECTORY
  if (!directory) return
  const framework = path.join(directory, 'Sparkle.framework')
  const app = path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents')
  const headers = path.join(framework, 'Headers', 'SPUUpdater.h')
  if (!existsSync(headers)) throw new Error('Sparkle distribution headers are missing')
  const run = (file, args) => execFileSync(file, args, { stdio: 'inherit' })

  run('/usr/bin/ditto', [framework, path.join(app, 'Frameworks', 'Sparkle.framework')])
  run('/usr/bin/ditto', [path.join(directory, 'LICENSE'), path.join(app, 'Resources', 'Sparkle-LICENSE.txt')])
  run('/usr/bin/xcrun', [
    'clang', '-arch', 'arm64', '-mmacosx-version-min=12.0', '-fobjc-arc', '-F', directory,
    '-framework', 'Sparkle', '-framework', 'AppKit',
    '-Wl,-rpath,@executable_path/../Frameworks',
    'native/macos/update-driver.m', '-o', path.join(app, 'MacOS', 'MoyuUpdateDriver')
  ])
  const plist = path.join(app, 'Info.plist')
  const publicKey = readFileSync(process.env.MOYU_SPARKLE_PUBLIC_KEY_FILE, 'utf8').trim()
  if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKey)) throw new Error('Expected a 32-byte Sparkle public key')
  const testFeed = process.env.MOYU_SPARKLE_TEST_FEED
  if (testFeed && !/^http:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9.-]+\.xml$/.test(testFeed)) {
    throw new Error('Sparkle test feed must use loopback')
  }
  const feed = testFeed || 'https://github.com/Clukay-Fun/moyu-tools/releases/latest/download/moyu-tools-mac-appcast.xml'
  const add = (key, type, value) => run('/usr/bin/plutil', ['-insert', key, '-' + type, value, plist])
  add('SUPublicEDKey', 'string', publicKey)
  add('SUFeedURL', 'string', feed)
  add('SUVerifyUpdateBeforeExtraction', 'bool', 'YES')
  add('SURequireSignedFeed', 'bool', 'YES')
  add('SUEnableAutomaticChecks', 'bool', 'NO')
}

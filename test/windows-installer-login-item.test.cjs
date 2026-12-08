const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

// The NSIS installer registers the login item at install time. It must write exactly the
// entry Electron's setLoginItemSettings() writes (Electron 33, Windows), otherwise the tray
// checkbox cannot detect or remove it:
//   HKCU\...\Run  "electron.app.<ProductName>" = "<execPath> <args joined by space>" (unquoted)

const builderYml = fs.readFileSync('electron-builder.yml', 'utf8')
const mainTs = fs.readFileSync('src/main/main.ts', 'utf8')
const nsisPath = 'resources/installer.nsh'

function nsisCode() {
  // Drop comments so assertions only look at directives that are actually compiled.
  return fs.readFileSync(nsisPath, 'utf8')
    .split(/\r?\n/)
    .filter(line => !/^\s*[;#]/.test(line))
    .join('\n')
}

function macroBody(code, name) {
  const match = code.match(new RegExp(`!macro ${name}\\n([\\s\\S]*?)!macroend`))
  assert.ok(match, `missing !macro ${name}`)
  return match[1]
}

test('electron-builder includes the custom NSIS script', () => {
  const nsisSection = builderYml.split(/^nsis:\s*$/m)[1]
  assert.ok(nsisSection, 'missing nsis section')
  const include = nsisSection.match(/^\s+include:\s*(\S+)\s*$/m)
  assert.ok(include, 'nsis.include is not set')
  assert.equal(include[1], nsisPath)
  assert.ok(fs.existsSync(nsisPath))
})

test('installer writes the same Run entry Electron writes', () => {
  const code = nsisCode()
  const backgroundArg = mainTs.match(/const BACKGROUND_ARG = '([^']+)'/)[1]
  const productName = builderYml.match(/^productName:\s*(.+)$/m)[1].trim()
  assert.equal(productName, 'PC Management Assistant')

  assert.match(code, /!define PCMA_RUN_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Run"/)
  assert.match(code, /!define PCMA_LOGIN_ITEM_NAME "electron\.app\.\$\{PRODUCT_NAME\}"/)

  const install = macroBody(code, 'customInstall')
  const write = install.match(/WriteRegStr HKCU "\$\{PCMA_RUN_KEY\}" "\$\{PCMA_LOGIN_ITEM_NAME\}" "(.+)"/)
  assert.ok(write, 'customInstall must write the HKCU Run value')

  // Simulate both sides for a typical per-user install path (contains spaces).
  // Format verified against Electron v33.4.11 shell/browser/browser_win.cc FormatCommandLineString;
  // re-check on Electron upgrades.
  const instDir = 'C:\\Users\\user\\AppData\\Local\\Programs\\pc-management-assistant'
  const execPath = `${instDir}\\${productName}.exe`
  const nsisValue = write[1]
    .replace('$INSTDIR', instDir)
    .replace('${APP_EXECUTABLE_FILENAME}', `${productName}.exe`)
  const electronValue = [execPath, backgroundArg].join(' ')
  assert.equal(nsisValue, electronValue)
})

test('updates keep the user choice and uninstall removes the entry', () => {
  const code = nsisCode()
  const install = macroBody(code, 'customInstall')
  const uninstall = macroBody(code, 'customUnInstall')

  // Each registry change must sit inside its own `${ifNot} ${isUpdated}` ... `${endIf}` block.
  const guarded = body => {
    const match = body.match(/\$\{ifNot\} \$\{isUpdated\}\n([\s\S]*?)\$\{endIf\}/)
    assert.ok(match, 'missing ${ifNot} ${isUpdated} guard')
    assert.doesNotMatch(body.replace(match[0], ''), /RegStr|RegValue/)
    return match[1]
  }
  assert.match(guarded(install), /WriteRegStr HKCU/)
  const removal = guarded(uninstall)
  assert.match(removal, /DeleteRegValue HKCU "\$\{PCMA_RUN_KEY\}" "\$\{PCMA_LOGIN_ITEM_NAME\}"/)
  assert.match(removal, /DeleteRegValue HKCU "\$\{PCMA_STARTUP_APPROVED_KEY\}" "\$\{PCMA_LOGIN_ITEM_NAME\}"/)
})

test('app keeps Electron default login item name on Windows', () => {
  // A custom name or AppUserModelID would move the entry away from "electron.app.<ProductName>".
  const options = mainTs.match(/function loginItemOptions\(\)[\s\S]*?\n\}/)[0]
  assert.match(options, /path: process\.execPath, args: \[BACKGROUND_ARG\]/)
  assert.doesNotMatch(options, /\bname\s*:/)
  assert.doesNotMatch(mainTs, /setAppUserModelId/)
})

test('NSIS script is ASCII-only to avoid installer encoding issues', () => {
  const raw = fs.readFileSync(nsisPath)
  assert.ok(raw.every(byte => byte < 0x80))
})

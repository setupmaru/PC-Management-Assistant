const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { promisify } = require('node:util')
const ts = require('typescript')
function harness(mode) {
  let resultPath, worker, launcher
  const execFile = () => {}
  execFile[promisify.custom] = async (file, args, options) => {
    assert.equal(file, 'powershell.exe')
    assert.equal(options.timeout, 120000)
    launcher = Buffer.from(args.at(-1), 'base64').toString('utf16le')
    assert.match(launcher, /-Verb RunAs/)
    assert.match(launcher, /-Wait -PassThru/)
    worker = Buffer.from(launcher.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)[1], 'base64').toString('utf16le')
    resultPath = worker.match(/WriteAllText\('((?:[^']|'')*)'/)[1].replace(/''/g, "'")
    if (mode === 'timeout') throw new Error('timed out')
    if (mode === 'cancel') return { stdout: JSON.stringify({ success: false, cancelled: true }), stderr: '' }
    fs.writeFileSync(resultPath, JSON.stringify(mode === 'worker-error' ? { success: false, error: 'read failed' } : { success: true, output: '{"BootLogStatus":"ready"}' }))
    return { stdout: '{"success":true}', stderr: '' }
  }
  const module = { exports: {} }
  const source = ts.transpileModule(fs.readFileSync('src/main/utils/powershell.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  vm.runInNewContext(source, { module, exports: module.exports, Buffer, require: name => name === 'child_process' ? { execFile } : require(name) })
  return { run: module.exports.runPowerShellElevated, cleaned: () => !fs.existsSync(path.dirname(resultPath)), worker: () => worker }
}
test('UAC helper captures Unicode script output through a unique file and cleans up', async () => {
  const h = harness('success')
  assert.equal(await h.run("Write-Output '부팅 기록'"), '{"BootLogStatus":"ready"}')
  assert.match(h.worker(), /부팅 기록/)
  assert.equal(h.cleaned(), true)
})
for (const [mode, expected] of [['cancel', /권한 요청이 취소/], ['worker-error', /read failed/], ['timeout', /timed out/]]) {
  test(`UAC helper reports ${mode} and removes temporary output`, async () => {
    const h = harness(mode)
    await assert.rejects(() => h.run("Write-Output 'read-only'"), expected)
    assert.equal(h.cleaned(), true)
  })
}

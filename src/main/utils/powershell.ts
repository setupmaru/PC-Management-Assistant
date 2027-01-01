import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'

const execFileAsync = promisify(execFile)

/** Run an explicitly requested read with Windows UAC consent. */
export async function runPowerShellElevated(script: string, timeoutMs = 120_000): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pcma-boot-'))
  const resultPath = path.join(directory, 'result.json')
  const literal = (value: string) => `'${value.replace(/'/g, "''")}'`
  const worker = `
$ErrorActionPreference = 'Stop'
try {
  $output = & { ${script} }
  $result = @{ success = $true; output = ($output -join [Environment]::NewLine) }
} catch {
  $result = @{ success = $false; error = $_.Exception.Message }
}
[IO.File]::WriteAllText(${literal(resultPath)}, ($result | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
`
  const encoded = Buffer.from(worker, 'utf16le').toString('base64')
  try {
    const output = await runPowerShell(`
$ErrorActionPreference = 'Stop'
try {
  $child = Start-Process -FilePath "$PSHOME\\powershell.exe" -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}' -ErrorAction Stop
  if ($child.ExitCode -ne 0) { throw "Elevated reader exited with code $($child.ExitCode)" }
  @{ success = $true } | ConvertTo-Json -Compress
} catch {
  $cancelled = $false
  $exception = $_.Exception
  while ($null -ne $exception) {
    if ($exception.NativeErrorCode -eq 1223) { $cancelled = $true }
    $exception = $exception.InnerException
  }
  @{ success = $false; cancelled = $cancelled; error = $_.Exception.Message } | ConvertTo-Json -Compress
}
`, timeoutMs)
    const launch = JSON.parse(output)
    if (!launch.success) throw new Error(launch.cancelled
      ? '관리자 권한 요청이 취소되었습니다. 다시 조회하려면 권한 요청을 승인해주세요.'
      : `관리자 권한 조회를 시작하지 못했습니다. ${launch.error}`)
    const result = JSON.parse(await fs.readFile(resultPath, 'utf8'))
    if (!result.success) throw new Error(`관리자 권한 조회에 실패했습니다. ${result.error}`)
    return result.output
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * PowerShell 스크립트를 Base64 인코딩(UTF-16LE)으로 실행
 * 한글 경로 등 특수문자 포함 환경에서 안전하게 실행
 */
export async function runPowerShell(script: string, timeoutMs = 15000): Promise<string> {
  const utf8Script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
${script}
`
  const encoded = Buffer.from(utf8Script, 'utf16le').toString('base64')

  const { stdout, stderr } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded,
    ],
    {
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024, // 10MB
      encoding: 'utf8',
    }
  )

  if (stderr && !stdout) {
    throw new Error(`PowerShell error: ${stderr}`)
  }

  return stdout.trim()
}

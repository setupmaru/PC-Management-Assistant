import fs from 'fs'
import os from 'os'
import path from 'path'
import { ObsAudioConfig } from '../../shared/broadcast-guard'
import { ProcessInfo } from '../collectors/process-collector'

/**
 * INI 파일에서 특정 섹션의 키 값을 파싱한다.
 */
export function parseIniSectionValue(content: string, targetSection: string, targetKey: string): string | null {
  const normalizedTargetSection = targetSection.trim().toLowerCase()
  const normalizedTargetKey = targetKey.trim().toLowerCase()
  let currentSection = ''

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, '').trim()
    if (!line || line.startsWith(';') || line.startsWith('#')) continue

    const sectionMatch = line.match(/^\[(.+)\]$/)
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim().toLowerCase()
      continue
    }

    if (currentSection !== normalizedTargetSection) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue

    const key = line.slice(0, eqIndex).trim().toLowerCase()
    if (key === normalizedTargetKey) {
      return line.slice(eqIndex + 1).trim()
    }
  }

  return null
}

export function getObsConfigDirectory(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    return path.join(appData, 'obs-studio')
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'obs-studio')
  }
  return path.join(homeDir, '.config', 'obs-studio')
}

export function isObsProcessRunning(processes: Pick<ProcessInfo, 'name'>[] = []): boolean {
  return processes.some((proc) => /^obs(64|32)?(\.exe)?$/i.test(proc.name.trim()))
}

export interface ObsConfigReadOptions {
  configDir?: string
  processes?: Pick<ProcessInfo, 'name'>[]
}

/**
 * OBS Studio의 글로벌 설정(global.ini / user.ini)과 활성 프로필(basic.ini)에서
 * 오디오 샘플레이트 및 채널 구성을 읽는다.
 */
export function readObsAudioConfig(options: ObsConfigReadOptions = {}): ObsAudioConfig {
  const configDir = options.configDir ?? getObsConfigDirectory()
  const running = isObsProcessRunning(options.processes)

  const empty: ObsAudioConfig = {
    detected: false,
    configPath: null,
    profileName: null,
    sampleRateHz: null,
    channelSetup: null,
    running,
  }

  if (!fs.existsSync(configDir)) {
    return empty
  }

  // OBS 31+는 user.ini에 프로필 정보를 저장하며, 이전 버전은 global.ini를 사용한다.
  const globalCandidates = [
    path.join(configDir, 'user.ini'),
    path.join(configDir, 'global.ini'),
  ]

  let profileName: string | null = null
  let profileDir: string | null = null

  for (const candidate of globalCandidates) {
    if (!fs.existsSync(candidate)) continue
    try {
      const content = fs.readFileSync(candidate, 'utf8')
      profileName = profileName ?? parseIniSectionValue(content, 'Basic', 'Profile')
      profileDir = profileDir ?? parseIniSectionValue(content, 'Basic', 'ProfileDir')
      if (profileName && profileDir) break
    } catch {
      // 다음 후보 파일을 시도한다.
    }
  }

  const profilesRoot = path.join(configDir, 'basic', 'profiles')
  let resolvedProfileDir = profileDir || profileName

  if ((!resolvedProfileDir || !fs.existsSync(path.join(profilesRoot, resolvedProfileDir, 'basic.ini')))
    && fs.existsSync(profilesRoot)) {
    try {
      const entries = fs.readdirSync(profilesRoot, { withFileTypes: true })
      const firstDir = entries.find((entry) => entry.isDirectory()
        && fs.existsSync(path.join(profilesRoot, entry.name, 'basic.ini')))
      if (firstDir) {
        resolvedProfileDir = firstDir.name
        profileName = profileName ?? firstDir.name
      }
    } catch {
      // ignore profile directory enumeration failures
    }
  }

  if (!resolvedProfileDir) {
    return {
      detected: true,
      configPath: configDir,
      profileName,
      sampleRateHz: 48000, // OBS 기본값
      channelSetup: 'Stereo',
      running,
    }
  }

  const basicIniPath = path.join(profilesRoot, resolvedProfileDir, 'basic.ini')
  if (!fs.existsSync(basicIniPath)) {
    return {
      detected: true,
      configPath: configDir,
      profileName: profileName ?? resolvedProfileDir,
      sampleRateHz: 48000,
      channelSetup: 'Stereo',
      running,
    }
  }

  try {
    const basicIni = fs.readFileSync(basicIniPath, 'utf8')
    const rawRate = parseIniSectionValue(basicIni, 'Audio', 'SampleRate')
    const parsedRate = rawRate ? Number.parseInt(rawRate, 10) : 48000
    const sampleRateHz = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 48000
    const channelSetup = parseIniSectionValue(basicIni, 'Audio', 'ChannelSetup') || 'Stereo'

    return {
      detected: true,
      configPath: basicIniPath,
      profileName: profileName ?? resolvedProfileDir,
      sampleRateHz,
      channelSetup,
      running,
    }
  } catch {
    return {
      detected: true,
      configPath: basicIniPath,
      profileName: profileName ?? resolvedProfileDir,
      sampleRateHz: null,
      channelSetup: null,
      running,
    }
  }
}

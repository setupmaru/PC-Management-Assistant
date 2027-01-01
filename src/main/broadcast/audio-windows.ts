import { execFile } from 'child_process'
import { readdir, stat } from 'fs/promises'
import { isAbsolute, join } from 'path'
import { promisify } from 'util'
import { AudioDeviceInfo } from '../../shared/broadcast-guard'
import { runPowerShell } from '../utils/powershell'

const execFileAsync = promisify(execFile)

export interface UploadNetworkProbeResult {
  target: string
  attempts: number
  successes: number
  lossPercent: number
  averageLatencyMs: number | null
  jitterMs: number | null
  samplesMs: number[]
}

const SAFE_DEVICE_ID_PATTERN = /^\{[0-9a-fA-F.-]+\}\.\{[0-9a-fA-F-]+\}$|^[A-Za-z0-9._\\{}-]{4,200}$/

function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function safeTarget(value: string): string {
  const normalized = String(value ?? '').trim()
  if (!/^(?=.{1,253}$)[a-zA-Z0-9.-]+$/.test(normalized)) return '1.1.1.1'
  return normalized
}

export function isValidWindowsAudioDeviceId(deviceId: string): boolean {
  const normalized = String(deviceId ?? '').trim()
  return SAFE_DEVICE_ID_PATTERN.test(normalized)
}

/**
 * Windows CoreAudio (WASAPI) COM 인터페이스로 활성/연결 해제된 모든 재생·녹음 장치,
 * 기본 장치 여부, 현재 설정된 샘플레이트(Hz)와 채널 수를 조회한다.
 */
const WINDOWS_LIST_AUDIO_SCRIPT = `
$csharp = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace SetupMaruAudio {
    [StructLayout(LayoutKind.Sequential)]
    public struct PROPERTYKEY {
        public Guid fmtid;
        public uint pid;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct BLOB {
        public int cbSize;
        public IntPtr pBlobData;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct PROPVARIANT {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(2)] public ushort wReserved1;
        [FieldOffset(4)] public ushort wReserved2;
        [FieldOffset(6)] public ushort wReserved3;
        [FieldOffset(8)] public IntPtr ptrVal;
        [FieldOffset(8)] public BLOB blobVal;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {
        int GetCount(out uint cProps);
        int GetAt(uint iProp, out PROPERTYKEY pkey);
        int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
        int SetValue(ref PROPERTYKEY key, ref PROPVARIANT propvar);
        int Commit();
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        int OpenPropertyStore(uint stgmAccess, out IPropertyStore ppProperties);
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
        int GetState(out uint pdwState);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection {
        int GetCount(out uint pcDevices);
        int Item(uint nDevice, out IMMDevice ppDevice);
    }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumeratorCom {}

    public class DeviceRecord {
        public string Id;
        public string Name;
        public string Kind;
        public bool IsDefault;
        public bool IsDefaultCommunication;
        public int SampleRateHz;
        public int Channels;
        public string State;
    }

    public static class AudioInspector {
        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PROPVARIANT pvar);

        private static PROPERTYKEY PKEY_Device_FriendlyName = new PROPERTYKEY {
            fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"),
            pid = 14
        };

        private static PROPERTYKEY PKEY_AudioEngine_DeviceFormat = new PROPERTYKEY {
            fmtid = new Guid("F19F064D-082C-4E27-BC73-6882A1BB8E4C"),
            pid = 0
        };

        private static string GetDefaultId(IMMDeviceEnumerator enumerator, int dataFlow, int role) {
            try {
                IMMDevice dev;
                if (enumerator.GetDefaultAudioEndpoint(dataFlow, role, out dev) == 0 && dev != null) {
                    string id;
                    dev.GetId(out id);
                    return id;
                }
            } catch {}
            return null;
        }

        private static string MapState(uint state) {
            if (state == 1) return "active";
            if (state == 2) return "disabled";
            if (state == 8) return "unplugged";
            return "unknown";
        }

        public static List<DeviceRecord> ListDevices() {
            var list = new List<DeviceRecord>();
            var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());

            string defRender = GetDefaultId(enumerator, 0, 0);
            string defRenderComm = GetDefaultId(enumerator, 0, 2);
            string defCapture = GetDefaultId(enumerator, 1, 0);
            string defCaptureComm = GetDefaultId(enumerator, 1, 2);

            for (int flow = 0; flow <= 1; flow++) {
                IMMDeviceCollection collection;
                // ACTIVE(1) | DISABLED(2) | UNPLUGGED(8) = 11
                if (enumerator.EnumAudioEndpoints(flow, 11, out collection) != 0 || collection == null) continue;
                uint count;
                collection.GetCount(out count);
                for (uint i = 0; i < count; i++) {
                    try {
                        IMMDevice dev;
                        if (collection.Item(i, out dev) != 0 || dev == null) continue;
                        string id;
                        dev.GetId(out id);
                        uint state;
                        dev.GetState(out state);

                        string name = id;
                        int sampleRate = 0;
                        int channels = 0;

                        IPropertyStore store;
                        if (dev.OpenPropertyStore(0, out store) == 0 && store != null) {
                            PROPVARIANT pvName;
                            if (store.GetValue(ref PKEY_Device_FriendlyName, out pvName) == 0) {
                                try {
                                    if (pvName.vt == 31 && pvName.ptrVal != IntPtr.Zero) {
                                        name = Marshal.PtrToStringUni(pvName.ptrVal);
                                    }
                                } finally {
                                    PropVariantClear(ref pvName);
                                }
                            }

                            PROPVARIANT pvFmt;
                            if (store.GetValue(ref PKEY_AudioEngine_DeviceFormat, out pvFmt) == 0) {
                                try {
                                    if (pvFmt.vt == 65 && pvFmt.blobVal.cbSize >= 8 && pvFmt.blobVal.pBlobData != IntPtr.Zero) {
                                        channels = Marshal.ReadInt16(pvFmt.blobVal.pBlobData, 2);
                                        sampleRate = Marshal.ReadInt32(pvFmt.blobVal.pBlobData, 4);
                                    }
                                } finally {
                                    PropVariantClear(ref pvFmt);
                                }
                            }
                        }

                        bool isRender = (flow == 0);
                        list.Add(new DeviceRecord {
                            Id = id,
                            Name = string.IsNullOrEmpty(name) ? id : name,
                            Kind = isRender ? "playback" : "recording",
                            IsDefault = isRender ? (id == defRender) : (id == defCapture),
                            IsDefaultCommunication = isRender ? (id == defRenderComm) : (id == defCaptureComm),
                            SampleRateHz = sampleRate,
                            Channels = channels,
                            State = MapState(state)
                        });
                    } catch {}
                }
            }
            return list;
        }
    }
}
"@

if (-not ([System.Management.Automation.PSTypeName]'SetupMaruAudio.AudioInspector').Type) {
  Add-Type -TypeDefinition $csharp -Language CSharp
}
$devices = [SetupMaruAudio.AudioInspector]::ListDevices()
ConvertTo-Json -InputObject @($devices) -Compress -Depth 4
`

function buildSetDefaultAudioScript(deviceId: string): string {
  return `
$csharp = @"
using System;
using System.Runtime.InteropServices;

namespace SetupMaruAudioSwitch {
    [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
    class PolicyConfigClient {}

    [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPolicyConfig {
        int GetMixFormat(string pszDeviceName, IntPtr ppFormat);
        int GetDeviceFormat(string pszDeviceName, int bDefault, IntPtr ppFormat);
        int ResetDeviceFormat(string pszDeviceName);
        int SetDeviceFormat(string pszDeviceName, IntPtr pEndpointFormat, IntPtr mixFormat);
        int GetProcessingPeriod(string pszDeviceName, int bDefault, IntPtr pmftDefaultPeriod, IntPtr pmftMinimumPeriod);
        int SetProcessingPeriod(string pszDeviceName, IntPtr pmftPeriod);
        int GetShareMode(string pszDeviceName, IntPtr pMode);
        int SetShareMode(string pszDeviceName, IntPtr mode);
        int GetPropertyValue(string pszDeviceName, IntPtr key, IntPtr pv);
        int SetPropertyValue(string pszDeviceName, IntPtr key, IntPtr pv);
        int SetDefaultEndpoint([In, MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, [In] int eRole);
        int SetEndpointVisibility([In, MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, [In] int bVisible);
    }

    [ComImport, Guid("568B9108-44BF-40B4-9006-86AFE5B5A620"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPolicyConfigVista {
        int GetMixFormat(string pszDeviceName, IntPtr ppFormat);
        int GetDeviceFormat(string pszDeviceName, int bDefault, IntPtr ppFormat);
        int SetDeviceFormat(string pszDeviceName, IntPtr pEndpointFormat, IntPtr mixFormat);
        int GetProcessingPeriod(string pszDeviceName, int bDefault, IntPtr pmftDefaultPeriod, IntPtr pmftMinimumPeriod);
        int SetProcessingPeriod(string pszDeviceName, IntPtr pmftPeriod);
        int GetShareMode(string pszDeviceName, IntPtr pMode);
        int SetShareMode(string pszDeviceName, IntPtr mode);
        int GetPropertyValue(string pszDeviceName, IntPtr key, IntPtr pv);
        int SetPropertyValue(string pszDeviceName, IntPtr key, IntPtr pv);
        int SetDefaultEndpoint([In, MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, [In] int eRole);
        int SetEndpointVisibility([In, MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, [In] int bVisible);
    }

    public static class DefaultAudioSwitcher {
        public static bool SetDefault(string deviceId) {
            object client = new PolicyConfigClient();
            IPolicyConfig pc = client as IPolicyConfig;
            if (pc != null) {
                int hr0 = pc.SetDefaultEndpoint(deviceId, 0);
                int hr1 = pc.SetDefaultEndpoint(deviceId, 1);
                int hr2 = pc.SetDefaultEndpoint(deviceId, 2);
                return hr0 == 0 || hr1 == 0 || hr2 == 0;
            }
            IPolicyConfigVista vista = client as IPolicyConfigVista;
            if (vista != null) {
                int hr0 = vista.SetDefaultEndpoint(deviceId, 0);
                int hr1 = vista.SetDefaultEndpoint(deviceId, 1);
                int hr2 = vista.SetDefaultEndpoint(deviceId, 2);
                return hr0 == 0 || hr1 == 0 || hr2 == 0;
            }
            return false;
        }
    }
}
"@

if (-not ([System.Management.Automation.PSTypeName]'SetupMaruAudioSwitch.DefaultAudioSwitcher').Type) {
  Add-Type -TypeDefinition $csharp -Language CSharp
}
$ok = [SetupMaruAudioSwitch.DefaultAudioSwitcher]::SetDefault(${psLiteral(deviceId)})
@{ success = [bool]$ok } | ConvertTo-Json -Compress
`
}

interface RawAudioDevice {
  Id?: string
  Name?: string
  Kind?: string
  IsDefault?: boolean
  IsDefaultCommunication?: boolean
  SampleRateHz?: number
  Channels?: number
  State?: string
}

export function normalizeRawAudioDevices(raw: unknown): AudioDeviceInfo[] {
  const items = Array.isArray(raw) ? raw : raw ? [raw] : []
  const result: AudioDeviceInfo[] = []

  for (const item of items as RawAudioDevice[]) {
    if (!item || typeof item !== 'object' || typeof item.Id !== 'string' || !item.Id.trim()) continue
    const kind = item.Kind === 'recording' ? 'recording' : 'playback'
    const state = item.State === 'active' || item.State === 'disabled' || item.State === 'unplugged'
      ? item.State
      : 'unknown'
    const sampleRate = typeof item.SampleRateHz === 'number' && Number.isFinite(item.SampleRateHz) && item.SampleRateHz > 0
      ? Math.round(item.SampleRateHz)
      : null
    const channels = typeof item.Channels === 'number' && Number.isFinite(item.Channels) && item.Channels > 0
      ? Math.round(item.Channels)
      : null

    result.push({
      id: item.Id.trim(),
      name: (typeof item.Name === 'string' && item.Name.trim()) ? item.Name.trim() : item.Id.trim(),
      kind,
      isDefault: Boolean(item.IsDefault),
      isDefaultCommunication: Boolean(item.IsDefaultCommunication),
      sampleRateHz: sampleRate,
      channels,
      state,
    })
  }

  return result
}

export async function listWindowsAudioDevices(): Promise<AudioDeviceInfo[]> {
  if (process.platform !== 'win32') return []
  try {
    const output = await runPowerShell(WINDOWS_LIST_AUDIO_SCRIPT, 12_000)
    if (!output) return []
    return normalizeRawAudioDevices(JSON.parse(output))
  } catch (error) {
    console.error('[broadcast-guard] CoreAudio list failed, trying WMI fallback:', error)
    try {
      const fallback = await runPowerShell(`
$items = Get-CimInstance Win32_SoundDevice | ForEach-Object {
  @{
    Id = [string]$_.DeviceID
    Name = [string]$_.Name
    Kind = 'playback'
    IsDefault = $false
    IsDefaultCommunication = $false
    SampleRateHz = 0
    Channels = 0
    State = if ($_.Status -eq 'OK') { 'active' } else { 'unknown' }
  }
}
ConvertTo-Json -InputObject @($items) -Compress
`, 8_000)
      if (!fallback) return []
      return normalizeRawAudioDevices(JSON.parse(fallback))
    } catch {
      return []
    }
  }
}

export async function setWindowsDefaultAudioDevice(deviceId: string): Promise<{ success: boolean; error?: string }> {
  if (process.platform !== 'win32') {
    return { success: false, error: '기본 오디오 장치 원클릭 복구는 Windows에서만 지원됩니다.' }
  }
  if (!isValidWindowsAudioDeviceId(deviceId)) {
    return { success: false, error: '올바르지 않은 오디오 장치 ID입니다.' }
  }
  try {
    const output = await runPowerShell(buildSetDefaultAudioScript(deviceId), 10_000)
    const parsed = output ? JSON.parse(output) as { success?: boolean } : {}
    if (!parsed.success) {
      return { success: false, error: 'Windows 기본 오디오 장치를 변경하지 못했습니다. 장치가 연결되어 있는지 확인하세요.' }
    }
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: `오디오 장치 복구 중 오류: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function findNvidiaSmi(): Promise<string | undefined> {
  const windows = process.env.SystemRoot || process.env.WINDIR || ''
  const programs = process.env.ProgramW6432 || process.env.ProgramFiles || ''
  const system32 = isAbsolute(windows) ? join(windows, 'System32') : undefined
  const candidates = [
    system32 ? join(system32, 'nvidia-smi.exe') : undefined,
    isAbsolute(programs) ? join(programs, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe') : undefined,
  ]
  for (const exe of candidates) {
    if (!exe) continue
    if ((await stat(exe).catch(() => undefined))?.isFile()) return exe
  }
  if (!system32) return undefined
  const store = join(system32, 'DriverStore', 'FileRepository')
  const entries = await readdir(store, { withFileTypes: true }).catch(() => [])
  let newest: { exe: string; modified: number } | undefined
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^nv.*\.inf_/i.test(entry.name)) continue
    const exe = join(store, entry.name, 'nvidia-smi.exe')
    const file = await stat(exe).catch(() => undefined)
    if (file?.isFile() && (!newest || file.mtimeMs > newest.modified)) {
      newest = { exe, modified: file.mtimeMs }
    }
  }
  return newest?.exe
}

/**
 * GPU 하드웨어 인코더(NVENC / Windows VideoEncode 엔진) 사용률(%)을 측정한다.
 */
export async function measureGpuEncoderLoad(): Promise<number | null> {
  if (process.platform === 'win32') {
    const smi = await findNvidiaSmi()
    if (smi) {
      try {
        const { stdout } = await execFileAsync(
          smi,
          ['--query-gpu=utilization.encoder', '--format=csv,noheader,nounits'],
          { windowsHide: true, timeout: 4_000, encoding: 'utf8' },
        )
        const first = stdout.trim().split(/\r?\n/)[0]?.trim()
        const parsed = Number.parseFloat(first ?? '')
        if (Number.isFinite(parsed)) {
          return Math.round(Math.min(100, Math.max(0, parsed)))
        }
      } catch {
        // fallback to Windows GPU performance counter
      }
    }

    try {
      const output = await runPowerShell(`
$samples = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine |
  Where-Object { $_.Name -like '*engtype_VideoEncode*' }
$total = ($samples | Measure-Object -Property UtilizationPercentage -Sum).Sum
if ($null -ne $total) {
  [Console]::WriteLine(([math]::Round([double]$total, 1)).ToString([Globalization.CultureInfo]::InvariantCulture))
}
`, 5_000)
      const parsed = Number.parseFloat(output)
      if (Number.isFinite(parsed)) {
        return Math.round(Math.min(100, Math.max(0, parsed)))
      }
    } catch {
      return null
    }
  }
  return null
}

/**
 * 방송 송출 안정성 판단을 위해 연속 ICMP 버스트 측정으로 지터(ms)와 패킷로스(%)를 실측한다.
 */
export function computeJitterMs(samplesMs: number[]): number | null {
  if (samplesMs.length < 2) return null
  let diffSum = 0
  for (let i = 1; i < samplesMs.length; i++) {
    diffSum += Math.abs(samplesMs[i] - samplesMs[i - 1])
  }
  return Number((diffSum / (samplesMs.length - 1)).toFixed(1))
}

export async function measureUploadNetworkStability(target = '1.1.1.1', attempts = 6): Promise<UploadNetworkProbeResult | null> {
  if (process.platform !== 'win32') return null
  const host = safeTarget(target)
  const count = Math.max(3, Math.min(10, Math.round(attempts)))
  try {
    const output = await runPowerShell(`
$ping = New-Object System.Net.NetworkInformation.Ping
$times = @()
$successes = 0
for ($i = 0; $i -lt ${count}; $i++) {
  try {
    $reply = $ping.Send(${psLiteral(host)}, 1200)
    if ($reply.Status -eq 'Success') {
      $successes++
      $times += [int]$reply.RoundtripTime
    }
  } catch {}
  Start-Sleep -Milliseconds 120
}
@{
  target = ${psLiteral(host)}
  attempts = ${count}
  successes = $successes
  samplesMs = @($times)
} | ConvertTo-Json -Compress
`, 12_000)
    if (!output) return null
    const parsed = JSON.parse(output) as {
      target?: string
      attempts?: number
      successes?: number
      samplesMs?: number[]
    }
    const totalAttempts = Number(parsed.attempts) || count
    const successes = Number(parsed.successes) || 0
    const samplesMs = Array.isArray(parsed.samplesMs)
      ? parsed.samplesMs.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value >= 0)
      : []
    const averageLatencyMs = samplesMs.length > 0
      ? Number((samplesMs.reduce((sum, v) => sum + v, 0) / samplesMs.length).toFixed(1))
      : null
    const lossPercent = Number((((totalAttempts - successes) / totalAttempts) * 100).toFixed(1))
    return {
      target: parsed.target || host,
      attempts: totalAttempts,
      successes,
      lossPercent,
      averageLatencyMs,
      jitterMs: computeJitterMs(samplesMs),
      samplesMs,
    }
  } catch {
    return null
  }
}

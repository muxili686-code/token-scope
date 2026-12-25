/**
 * 目录句柄扫描：配合 File System Access API，记住用户授权的目录后，
 * 以后一点即可重新扫描该目录下所有日志文件（无需再次手动选择）。
 * 也支持把易被清理的日志（如豆包工作）备份到用户指定的长久目录。
 * 浏览器不支持时由调用方回退到 webkitdirectory。
 */

// 真正的用量日志/账单扩展名（包含 .json 以支持 Gemini CLI / Continue 等会话日志）
const LOG_EXT = /\.(jsonl|json|csv|tsv|zstd|zst|db|sqlite|vscdb|ndjson|log)$/i
// 明确排除的噪音文件：工具调用渲染结果、回滚快照、常见配置文件等
const SKIP_FILE = /(^chatcmpl-|-render\.txt$|\.file-rollback\.|\.meta\.|saman_repair_|^\..*\.json$|^(package(-lock)?|tsconfig(\.[^.]+)?|jsconfig|settings(\.local)?|config|manifest|workspace|extensions|keybindings|bookmarks|preferences|launch|tasks|stats-cache|mcp|mcp_settings|auth|credentials|oauth_creds|google_accounts|installation_id|version|metadata|cache|index|installed_plugins|known_marketplaces)\.json$)/i
// 扫描时跳过的常见噪音目录，避免遍历 node_modules 等拖慢速度
const BASE_SKIP_DIRS = /^(node_modules|\.git|dist|build|\.cache|__pycache__|venv|\.venv|tool-results|Cache|Code Cache|GPUCache|DawnCache|Crashpad|BlobStorage|IndexedDB|Service Worker)$/i
// 单个文件超过 1.5GB 跳过（避免超大文件撑爆浏览器内存；大文本日志会走流式解析）
const MAX_FILE_BYTES = 1500 * 1024 * 1024

export type PickDirResult =
  | { ok: true; handle: FileSystemDirectoryHandle }
  | { ok: false; reason: 'cancelled' | 'unsupported' | 'security' | 'denied' | 'error'; message: string }

export interface ScannedFile {
  file: File
  path: string
}

export interface ScanResult {
  items: ScannedFile[]
  skippedEmpty: number
  skippedLarge: number
  skippedUnreadable: number
  truncated: boolean
  error?: { reason: 'not-found' | 'denied' | 'security' | 'error'; message: string }
}

export interface BackupResult {
  count: number
  names: string[]
  failed: number
  skippedLarge: number
}

/** 当前环境是否支持 File System Access API 目录选择器（需 HTTPS/localhost 且支持 showDirectoryPicker） */
export function supported(): boolean {
  if (typeof window === 'undefined') return false
  if (window.isSecureContext === false) return false
  return 'showDirectoryPicker' in window && typeof (window as any).showDirectoryPicker === 'function'
}

/** 生成符合 showDirectoryPicker 规范的 id（最多 32 位字母/数字/_/-） */
function safePickerId(raw?: string): string | undefined {
  if (!raw) return undefined
  const clean = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!clean) return undefined
  return ('ts-' + clean).slice(0, 32)
}

/** 分类 DOMException / 常见错误，给用户明确的原因 */
function classifyError(err: any): { reason: 'cancelled' | 'security' | 'denied' | 'not-found' | 'error'; message: string } {
  const name = err?.name || ''
  const msg = String(err?.message || '未知错误')
  if (name === 'AbortError') return { reason: 'cancelled', message: '已取消选择目录' }
  if (name === 'SecurityError') return { reason: 'security', message: '浏览器拦截了对该目录的访问（可能是系统受保护目录、内嵌窗口或非 HTTPS 环境）' }
  if (name === 'NotAllowedError') return { reason: 'denied', message: '没有获得目录读取权限，请重试并点击允许' }
  if (name === 'NotFoundError') return { reason: 'not-found', message: '原目录已移动、重命名或删除，请重新绑定' }
  return { reason: 'error', message: msg }
}

/** 弹出系统目录选择器（带详细错误原因，不再静默吞掉 SecurityError 等错误） */
export async function pickDirectoryDetailed(
  opts: { mode?: 'read' | 'readwrite'; id?: string; startIn?: string } = {}
): Promise<PickDirResult> {
  if (!supported()) {
    return { ok: false, reason: 'unsupported', message: '当前浏览器环境不支持记住目录（请使用最新版 Chrome/Edge，或改用「选择目录」按钮）' }
  }
  const pickerOpts: Record<string, any> = { mode: opts.mode ?? 'read' }
  const id = safePickerId(opts.id)
  if (id) pickerOpts.id = id
  if (opts.startIn) pickerOpts.startIn = opts.startIn
  try {
    // @ts-ignore - showDirectoryPicker 尚未进入所有 TS DOM 定义
    const handle: FileSystemDirectoryHandle = await window.showDirectoryPicker(pickerOpts)
    return { ok: true, handle }
  } catch (e: any) {
    // 某些旧版 Chromium 不接受 id / startIn 字段抛 TypeError：退回最简参数再试一次
    if (e?.name === 'TypeError' && (pickerOpts.id || pickerOpts.startIn)) {
      try {
        // @ts-ignore
        const handle: FileSystemDirectoryHandle = await window.showDirectoryPicker({ mode: opts.mode ?? 'read' })
        return { ok: true, handle }
      } catch (e2: any) {
        const c2 = classifyError(e2)
        return { ok: false, reason: c2.reason === 'not-found' ? 'error' : c2.reason, message: c2.message }
      }
    }
    const c = classifyError(e)
    return { ok: false, reason: c.reason === 'not-found' ? 'error' : c.reason, message: c.message }
  }
}

/** 弹出系统目录选择器，让用户选一次目录并授权 */
export async function pickDirectory(mode: 'read' | 'readwrite' = 'read'): Promise<FileSystemDirectoryHandle | null> {
  const res = await pickDirectoryDetailed({ mode })
  return res.ok ? res.handle : null
}

/** 检查已保存句柄是否仍有权限 */
export async function hasPermission(handle: FileSystemDirectoryHandle, mode: 'read' | 'readwrite' = 'read'): Promise<boolean> {
  try {
    const h = handle as any
    if (typeof h.queryPermission !== 'function') return true // 老浏览器按有权限处理，读取时再兜底
    const p = await h.queryPermission({ mode })
    return p === 'granted'
  } catch { return false }
}

/** 请求权限（需用户手势触发） */
export async function requestPermission(handle: FileSystemDirectoryHandle, mode: 'read' | 'readwrite' = 'read'): Promise<boolean> {
  try {
    const h = handle as any
    if (typeof h.requestPermission !== 'function') return true
    return await h.requestPermission({ mode }) === 'granted'
  } catch { return false }
}

/** 判断一个文件是否可能是用量日志（也供 webkitdirectory 回退复用） */
export function isCandidateLogFile(name: string): boolean {
  return LOG_EXT.test(name) && !SKIP_FILE.test(name)
}

/** 判断目录是否应跳过 */
export function shouldSkipDir(name: string, includeSubagents = false): boolean {
  if (BASE_SKIP_DIRS.test(name)) return true
  if (!includeSubagents && /^subagents$/i.test(name)) return true
  return false
}

/**
 * 递归扫描目录句柄，收集日志文件并附带跳过统计和明确错误信息。
 * 修复了此前遇到单个 0 字节文件就 return 提前终止整个目录遍历的 bug。
 */
export async function scanDirectoryDetailed(
  handle: FileSystemDirectoryHandle,
  opts: {
    maxFiles?: number
    maxDepth?: number
    includeSubagents?: boolean
    onProgress?: (found: number, currentDir: string) => void
  } = {}
): Promise<ScanResult> {
  const maxFiles = opts.maxFiles ?? 5000
  const maxDepth = opts.maxDepth ?? 8
  const includeSubagents = opts.includeSubagents ?? false
  const items: ScannedFile[] = []
  let skippedEmpty = 0
  let skippedLarge = 0
  let skippedUnreadable = 0
  let truncated = false
  let rootError: ScanResult['error']
  let lastProgressAt = 0

  function report(dirLabel: string, force = false) {
    if (!opts.onProgress) return
    const now = Date.now()
    if (force || now - lastProgressAt > 120) {
      lastProgressAt = now
      opts.onProgress(items.length, dirLabel)
    }
  }

  async function walk(dir: FileSystemDirectoryHandle, prefix: string, depth: number): Promise<void> {
    if (depth > maxDepth) { truncated = true; return }
    if (items.length >= maxFiles) { truncated = true; return }
    report(prefix || handle.name || '根目录')
    let iter: AsyncIterable<FileSystemHandle>
    try {
      // @ts-ignore - values() 迭代器在部分 TS 版本未定义
      iter = dir.values()
      // 先取第一个迭代动作以区分顶层 NotFound/NotAllowed
      for await (const entry of iter) {
        if (items.length >= maxFiles) { truncated = true; break }
        if (entry.kind === 'directory') {
          if (!shouldSkipDir(entry.name, includeSubagents)) {
            await walk(entry as FileSystemDirectoryHandle, prefix + entry.name + '/', depth + 1)
          }
        } else if (entry.kind === 'file' && isCandidateLogFile(entry.name)) {
          try {
            const f = await (entry as FileSystemFileHandle).getFile()
            if (f.size === 0) { skippedEmpty++; continue }
            if (f.size > MAX_FILE_BYTES) { skippedLarge++; continue }
            items.push({ file: f, path: prefix + entry.name })
            report(prefix || handle.name || '根目录')
          } catch {
            skippedUnreadable++
          }
        }
      }
    } catch (e: any) {
      if (depth === 0) {
        const c = classifyError(e)
        rootError = {
          reason: c.reason === 'cancelled' ? 'error' : c.reason,
          message: c.message,
        }
      } else {
        skippedUnreadable++
      }
    }
  }

  await walk(handle, '', 0)
  report(handle.name || '根目录', true)
  return { items, skippedEmpty, skippedLarge, skippedUnreadable, truncated, error: rootError }
}

/** 兼容旧调用签名 */
export async function scanDirectory(
  handle: FileSystemDirectoryHandle,
  opts: { maxFiles?: number; maxDepth?: number; includeSubagents?: boolean } = {}
): Promise<ScannedFile[]> {
  const res = await scanDirectoryDetailed(handle, opts)
  return res.items
}

/**
 * 把源目录顶层匹配 nameRe 的日志文件复制到备份目录（同名覆盖，保持追加后的最新内容）。
 * 用于定期备份会被自动清理的日志（如豆包工作 saman_frontend_*.log）。
 */
export async function copyLogsToBackup(
  src: FileSystemDirectoryHandle,
  dst: FileSystemDirectoryHandle,
  nameRe: RegExp
): Promise<BackupResult> {
  const names: string[] = []
  let failed = 0
  let skippedLarge = 0
  try {
    // @ts-ignore - values() 迭代器在部分 TS 版本未定义
    for await (const entry of src.values()) {
      if (entry.kind !== 'file' || !nameRe.test(entry.name)) continue
      try {
        const f = await (entry as FileSystemFileHandle).getFile()
        if (!f.size) continue
        if (f.size > MAX_FILE_BYTES) { skippedLarge++; continue }
        const dstFile = await dst.getFileHandle(entry.name, { create: true })
        const w = await dstFile.createWritable()
        try {
          const rs = typeof (f as any).stream === 'function' ? (f as any).stream() : null
          if (rs && typeof rs.pipeTo === 'function') {
            await rs.pipeTo(w)
          } else {
            await w.write(await f.arrayBuffer())
            await w.close()
          }
        } catch (err) {
          try { await w.abort() } catch { /* ignore */ }
          throw err
        }
        names.push(entry.name)
      } catch {
        failed++
      }
    }
  } catch {
    failed++
  }
  return { count: names.length, names, failed, skippedLarge }
}

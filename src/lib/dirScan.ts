/**
 * 目录句柄扫描：配合 File System Access API，记住用户授权的目录后，
 * 以后一点即可重新扫描该目录下所有日志文件（无需再次手动选择）。
 * 也支持把易被清理的日志（如豆包工作）备份到用户指定的长久目录。
 * 浏览器不支持时由调用方回退到 webkitdirectory。
 */

// 真正的用量日志/账单扩展名（txt 基本是工具渲染结果，不作为用量日志）
const LOG_EXT = /\.(jsonl|csv|zstd|zst|db|sqlite|vscdb|ndjson|log)$/i
// 明确排除的噪音文件：工具调用渲染结果、回滚快照、图片等
const SKIP_FILE = /(^chatcmpl-|-render\.txt$|\.file-rollback\.|\.meta\.|saman_repair_)/i
// 扫描时跳过的常见噪音目录，避免遍历 node_modules 等拖慢速度
const SKIP_DIRS = /^(node_modules|\.git|dist|build|\.cache|__pycache__|venv|\.venv|tool-results|subagents)$/i
// 单个文件超过 30MB 跳过（避免超大日志撑爆浏览器内存）
const MAX_FILE_BYTES = 1500 * 1024 * 1024

export function supported(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window
}

/** 弹出系统目录选择器，让用户选一次目录并授权 */
export async function pickDirectory(mode: 'read' | 'readwrite' = 'read'): Promise<FileSystemDirectoryHandle | null> {
  if (!supported()) return null
  try {
    // @ts-ignore - showDirectoryPicker 尚未进入所有 TS DOM 定义
    return await window.showDirectoryPicker({ mode })
  } catch {
    return null // 用户取消
  }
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

/**
 * 递归扫描目录句柄，收集日志文件，返回 {file, path, lastModified}。
 * 限制最多 3000 个文件、深度 6 层，避免超大目录卡死。
 */
export async function scanDirectory(
  handle: FileSystemDirectoryHandle,
  opts: { maxFiles?: number; maxDepth?: number } = {}
): Promise<Array<{ file: File; path: string }>> {
  const maxFiles = opts.maxFiles ?? 3000
  const maxDepth = opts.maxDepth ?? 6
  const out: Array<{ file: File; path: string }> = []

  async function walk(dir: FileSystemDirectoryHandle, prefix: string, depth: number): Promise<void> {
    if (depth > maxDepth || out.length >= maxFiles) return
    try {
      // @ts-ignore - values() 迭代器在部分 TS 版本未定义
      for await (const entry of dir.values()) {
        if (out.length >= maxFiles) break
        if (entry.kind === 'directory') {
          if (!SKIP_DIRS.test(entry.name)) await walk(entry as FileSystemDirectoryHandle, prefix + entry.name + '/', depth + 1)
        } else if (entry.kind === 'file' && LOG_EXT.test(entry.name) && !SKIP_FILE.test(entry.name)) {
          try {
            const f = await (entry as FileSystemFileHandle).getFile()
            if (f.size > MAX_FILE_BYTES || f.size === 0) return
            out.push({ file: f, path: prefix + entry.name })
          } catch { /* 单个文件读取失败则跳过 */ }
        }
      }
    } catch { /* 目录不可读则跳过 */ }
  }

  await walk(handle, '', 0)
  return out
}

/**
 * 把源目录顶层匹配 nameRe 的日志文件复制到备份目录（同名覆盖，保持追加后的最新内容）。
 * 用于定期备份会被自动清理的日志（如豆包工作 saman_frontend_*.log）。
 */
export async function copyLogsToBackup(
  src: FileSystemDirectoryHandle,
  dst: FileSystemDirectoryHandle,
  nameRe: RegExp
): Promise<{ count: number; names: string[] }> {
  const names: string[] = []
  try {
    // @ts-ignore - values() 迭代器在部分 TS 版本未定义
    for await (const entry of src.values()) {
      if (entry.kind !== 'file' || !nameRe.test(entry.name)) continue
      try {
        const f = await (entry as FileSystemFileHandle).getFile()
        if (!f.size || f.size > 1500 * 1024 * 1024) continue
        const dstFile = await dst.getFileHandle(entry.name, { create: true })
        const w = await dstFile.createWritable()
        try { await w.write(await f.arrayBuffer()) } finally { await w.close() }
        names.push(entry.name)
      } catch { /* 单个文件失败跳过 */ }
    }
  } catch { /* 目录不可读 */ }
  return { count: names.length, names }
}

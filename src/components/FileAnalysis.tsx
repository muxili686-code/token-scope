import { useMemo, useRef, useState, useEffect } from 'react'
import {
  UploadCloud, FolderOpen, FileText, Loader2, CheckCircle2, X, Trash2,
  Coins, Zap, Activity, MessageSquare, Repeat, Percent, ArrowRight,
  Info, AlertTriangle, ShieldCheck, ChevronRight, FlaskConical, Sparkles, RefreshCw, Database,
  Search, Copy, RotateCcw, Download,
} from 'lucide-react'
import type { UsageRecord, Price } from '../types'
import { parseBillFile } from '../lib/parsers'
import { matchPrice, calcCost, toCNY, aggregate } from '../lib/pricing'
import { fmtInt, fmtCompact, fmtMoney } from '../lib/format'
import { makeDemoRecords } from '../data/demo'
import { isZstd, isSQLite, parseZstdLog, parseSQLiteDB } from '../lib/binary'
import AgentLocations, { CODING_AGENTS, type Agent } from './AgentLocations'
import BillingGuide from './BillingGuide'
import BatchHistory from './BatchHistory'
import type { ImportBatch, AgentHandle } from '../lib/storage'
import { saveAgentHandle, loadAgentHandles, deleteAgentHandle } from '../lib/storage'
import {
  supported as dirApiSupported,
  pickDirectoryDetailed,
  hasPermission,
  requestPermission,
  scanDirectoryDetailed,
  copyLogsToBackup,
  isCandidateLogFile,
  shouldSkipDir,
  type ScannedFile,
} from '../lib/dirScan'
import { parseLargeTextFile } from '../lib/streamParse'
import { COLLECT_DIR_NAME, downloadCollectScript } from '../lib/collectScript'

interface Props {
  prices: Record<string, Price>
  rate: number
  batches: ImportBatch[]
  onData: (records: UsageRecord[], name?: string) => Promise<{ added: number; skipped: number }> | { added: number; skipped: number } | void
  onToast: (msg: string) => void
  onGoDashboard: () => void
  onGoPrices: () => void
  onRemoveBatch: (id: string) => void
  onRenameBatch: (id: string, name: string) => void
  onClearAll: () => void
  onOpenBatch: (ids: string[]) => void
}

interface FileStat { name: string; count: number; error?: string }

interface GrabResult {
  name: string
  files: number
  records: number
  added?: number
  skipped?: number
  failedFiles?: string[]
  hint?: string
  canRebind?: boolean
  isError?: boolean
  skippedEmpty?: number
  skippedLarge?: number
  skippedUnreadable?: number
  truncated?: boolean
}

interface PendingScan {
  agent: string
  items: ScannedFile[]
  selected: Set<number>
  skippedEmpty?: number
  skippedLarge?: number
  skippedUnreadable?: number
  truncated?: boolean
}

const BACKUP_ID = '豆包工作备份目录'

function isWindowsEnv(): boolean {
  if (typeof navigator === 'undefined') return true
  const ua = `${navigator.userAgent || ''} ${navigator.platform || ''}`
  return /win/i.test(ua)
}

function fmtSizeMB(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function fmtShortDate(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

export default function FileAnalysis({ prices, rate, batches, onData, onToast, onGoDashboard, onGoPrices, onRemoveBatch, onRenameBatch, onClearAll, onOpenBatch }: Props) {
  const [records, setRecords] = useState<UsageRecord[]>([])
  const [files, setFiles] = useState<FileStat[]>([])
  const [parsing, setParsing] = useState(false)
  const [parseProgress, setParseProgress] = useState<{ current: number; total: number; fileName: string } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [showPaste, setShowPaste] = useState(false)
  const [showBilling, setShowBilling] = useState(false)
  const [showAutoGrab, setShowAutoGrab] = useState(false)
  const [savedHandles, setSavedHandles] = useState<AgentHandle[]>([])
  const [grabbing, setGrabbing] = useState<string | null>(null)
  const [scanProgress, setScanProgress] = useState<{ agent: string; found: number; dir: string } | null>(null)
  const [grabResult, setGrabResult] = useState<GrabResult | null>(null)
  const [includeSubagents, setIncludeSubagents] = useState(false)
  // 扫描到的文件列表，等用户勾选确认后再导入
  const [pending, setPending] = useState<PendingScan | null>(null)
  const [pendingFilter, setPendingFilter] = useState('')
  const [backupBusy, setBackupBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const dirRef = useRef<HTMLInputElement>(null)
  const fallbackAgentRef = useRef<string | null>(null)
  const isWin = useMemo(() => isWindowsEnv(), [])

  // 载入已授权的 Agent 目录
  useEffect(() => { loadAgentHandles().then(setSavedHandles) }, [])

  /** 把工具目录转成当前系统可直接粘贴到文件夹地址栏的真实路径 */
  function pathHint(agentOrPath: Agent | string): string {
    if (typeof agentOrPath !== 'string') {
      if (isWin && agentOrPath.winPath) return agentOrPath.winPath
      if (!isWin && agentOrPath.macPath) return agentOrPath.macPath
      return agentOrPath.winPath || agentOrPath.macPath || agentOrPath.path.replace(/（.*$/, '').trim()
    }
    const found = CODING_AGENTS.find(a => a.name === agentOrPath)
    if (found) return pathHint(found)
    let s = agentOrPath.replace(/（.*$/, '').trim()
    if (isWin) {
      if (s.startsWith('~/')) return '%USERPROFILE%\\' + s.slice(2).replace(/\//g, '\\')
      if (/^AppData\/Local\//i.test(s)) return '%LOCALAPPDATA%\\' + s.slice('AppData/Local/'.length).replace(/\//g, '\\')
      if (/^AppData\/Roaming\//i.test(s)) return '%APPDATA%\\' + s.slice('AppData/Roaming/'.length).replace(/\//g, '\\')
      return s.replace(/\//g, '\\')
    }
    return s
  }

  function copyPath(agentOrPath: Agent | string) {
    const text = pathHint(agentOrPath)
    const tip = isWin
      ? '路径已复制！在选文件夹窗口顶部地址栏按 Ctrl+V 回车即可直达'
      : '路径已复制！在 Finder 窗口按 ⌘⇧G 粘贴回车即可直达'
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(
        () => onToast(tip),
        () => onToast('复制失败，请手动复制：' + text)
      )
    } else {
      onToast('请手动复制路径：' + text)
    }
  }

  function findAgentByName(name: string): Agent | undefined {
    return CODING_AGENTS.find(a => a.name === name)
  }

  /** 启动普通目录选择器回退（Firefox/Safari/内嵌浏览器/受限环境） */
  function openFallbackDirPicker(agentName?: string) {
    fallbackAgentRef.current = agentName || null
    dirRef.current?.click()
  }

  /** 处理普通目录选择器的结果：按扩展名过滤，若来自一键抓取则进入勾选确认列表 */
  function handleDirFallback(fileList: FileList | null) {
    if (!fileList || !fileList.length) return
    const agentName = fallbackAgentRef.current
    fallbackAgentRef.current = null
    const all = Array.from(fileList)
    if (!agentName) {
      handleFiles(all)
      return
    }
    const items: ScannedFile[] = []
    let skippedEmpty = 0
    for (const f of all) {
      const rel = (f as any).webkitRelativePath || f.name
      const parts = rel.split('/').slice(0, -1)
      if (parts.some((seg: string) => shouldSkipDir(seg, includeSubagents))) continue
      if (!isCandidateLogFile(f.name)) continue
      if (f.size === 0) { skippedEmpty++; continue }
      items.push({ file: f, path: rel })
    }
    items.sort((a, b) => b.file.lastModified - a.file.lastModified)
    if (!items.length) {
      setGrabResult({
        name: agentName,
        files: 0,
        records: 0,
        skippedEmpty,
        canRebind: true,
        hint: `所选目录里未找到可用日志文件。请确认选的是 ${pathHint(agentName)}（而不是安装目录或上级空白目录）。`,
      })
      return
    }
    setPendingFilter('')
    setPending({ agent: agentName, items, selected: new Set(items.map((_, i) => i)), skippedEmpty })
    onToast(`找到 ${items.length} 个日志文件，请勾选后确认导入`)
  }

  /** 首次或重新绑定：选一个 Agent → 弹系统目录选择器 → 记住句柄并立即扫描 */
  async function bindAgent(agent: Agent) {
    if (agent.fsaRestricted) {
      onToast(`「${agent.name}」位于 AppData 受保护目录，Chrome 不允许记住该目录；已改用兼容模式选目录（提示"上传"仅在本地读取，不联网）`)
      openFallbackDirPicker(agent.name)
      return
    }
    if (!dirApiSupported()) {
      onToast('当前环境不支持记住目录，已打开普通目录选择器（请选择该工具的日志目录）')
      openFallbackDirPicker(agent.name)
      return
    }
    setGrabResult(null)
    onToast(`请在弹窗中选 ${agent.name} 的日志目录（如提示"含有系统文件"，可改点右侧「直接选」或使用上方一键汇总脚本）`)
    const pick = await pickDirectoryDetailed({ mode: 'read', id: agent.id || agent.name })
    if (!pick.ok) {
      if (pick.reason === 'cancelled') return
      setGrabResult({
        name: agent.name,
        files: 0,
        records: 0,
        isError: true,
        canRebind: true,
        hint: `${pick.message}。你也可以点击下方「改用普通目录选择」直接导入，或使用上方「一键汇总脚本」汇总到桌面目录。`,
      })
      onToast(pick.message)
      return
    }
    const handle = pick.handle
    const rec: AgentHandle = { id: agent.name, name: agent.name, handle, savedAt: Date.now() }
    try {
      await saveAgentHandle(rec)
      setSavedHandles(prev => [...prev.filter(h => h.id !== rec.id), rec])
      onToast(`已记住 ${agent.name} 的目录，正在扫描…`)
    } catch {
      onToast(`已选中 ${agent.name} 的目录（浏览器未能持久保存授权，下次需重选），正在扫描…`)
    }
    await grabFromHandle(handle, agent.name)
  }

  /** 绑定汇总目录（桌面/TokenScope-Logs）：普通目录，Chrome 绝不拦截系统文件 */
  async function bindCollectedDir() {
    const label = COLLECT_DIR_NAME
    if (!dirApiSupported()) {
      onToast(`请在弹窗中选择「桌面\\${COLLECT_DIR_NAME}」目录`)
      openFallbackDirPicker(label)
      return
    }
    setGrabResult(null)
    onToast(`请在弹窗中选择「桌面\\${COLLECT_DIR_NAME}」（如未创建，先点左侧「下载汇总脚本」运行一次）`)
    const pick = await pickDirectoryDetailed({ mode: 'read', id: 'tokenscope-logs', startIn: 'desktop' })
    if (!pick.ok) {
      if (pick.reason !== 'cancelled') onToast(pick.message)
      return
    }
    const rec: AgentHandle = { id: label, name: label, handle: pick.handle, savedAt: Date.now() }
    try {
      await saveAgentHandle(rec)
      setSavedHandles(prev => [...prev.filter(h => h.id !== label), rec])
      onToast(`已绑定 ${label}，正在扫描全部汇总日志…`)
    } catch {
      onToast(`已选中 ${label}，正在扫描…`)
    }
    await grabFromHandle(pick.handle, label)
  }

  function handleDownloadScript() {
    const filename = downloadCollectScript(isWin)
    onToast(isWin
      ? `已下载 ${filename}：双击运行即可汇总到桌面\\${COLLECT_DIR_NAME}（纯本地不联网）`
      : `已下载 ${filename}：终端运行 bash ~/Downloads/${filename} 即可汇总到桌面/${COLLECT_DIR_NAME}`)
  }

  /** 一键重扫某个已授权 Agent 的目录：先列出文件让用户确认 */
  async function grabFromHandle(handle: FileSystemDirectoryHandle, name: string) {
    setGrabbing(name)
    setGrabResult(null)
    setPending(null)
    setPendingFilter('')
    setScanProgress({ agent: name, found: 0, dir: handle.name || name })
    try {
      let ok = await hasPermission(handle, 'read')
      if (!ok) ok = await requestPermission(handle, 'read')
      if (!ok) {
        setGrabResult({
          name,
          files: 0,
          records: 0,
          isError: true,
          canRebind: true,
          hint: '目录读取授权已失效或被拒绝。请点击「重新绑定」再选一次目录，或删除后重新添加。',
        })
        return
      }
      const res = await scanDirectoryDetailed(handle, {
        includeSubagents,
        onProgress: (found, dir) => setScanProgress({ agent: name, found, dir }),
      })
      if (res.error) {
        setGrabResult({
          name,
          files: 0,
          records: 0,
          isError: true,
          canRebind: true,
          hint: `无法读取目录「${handle.name || name}」：${res.error.message}`,
        })
        return
      }
      // 按修改时间倒序，最新的在前
      const found = res.items.sort((a, b) => b.file.lastModified - a.file.lastModified)
      if (!found.length) {
        const extra = res.skippedEmpty || res.skippedLarge
          ? `（已跳过空文件 ${res.skippedEmpty} 个、超大文件 ${res.skippedLarge} 个）`
          : ''
        setGrabResult({
          name,
          files: 0,
          records: 0,
          canRebind: true,
          skippedEmpty: res.skippedEmpty,
          skippedLarge: res.skippedLarge,
          skippedUnreadable: res.skippedUnreadable,
          truncated: res.truncated,
          hint: `这个文件夹里没有找到可用的用量日志${extra}。请确认选的是该工具存放会话日志的目录（不是安装目录或空文件夹）：${pathHint(name)}`,
        })
        return
      }
      // 默认全选，弹出确认列表（不自动导入）
      setPending({
        agent: name,
        items: found,
        selected: new Set(found.map((_, i) => i)),
        skippedEmpty: res.skippedEmpty,
        skippedLarge: res.skippedLarge,
        skippedUnreadable: res.skippedUnreadable,
        truncated: res.truncated,
      })
      onToast(`找到 ${found.length} 个日志文件，请勾选后确认导入`)
    } catch (e: any) {
      setGrabResult({
        name,
        files: 0,
        records: 0,
        isError: true,
        canRebind: true,
        hint: '读取目录时出错：' + (e?.message || '未知错误'),
      })
    } finally {
      setGrabbing(null)
      setScanProgress(null)
    }
  }

  /** 一键抓取全部已记住且仍有权限的目录（跳过需重新授权的目录并提示） */
  async function grabAllAuthorized() {
    const targets = savedHandles.filter(h => h.id !== BACKUP_ID)
    if (!targets.length) return
    setGrabbing('__all__')
    setGrabResult(null)
    setPending(null)
    const collected: ScannedFile[] = []
    const needAuth: string[] = []
    let skippedEmpty = 0, skippedLarge = 0, skippedUnreadable = 0
    try {
      for (const h of targets) {
        const ok = await hasPermission(h.handle, 'read')
        if (!ok) { needAuth.push(h.name); continue }
        setScanProgress({ agent: h.name, found: collected.length, dir: h.handle.name || h.name })
        const res = await scanDirectoryDetailed(h.handle, {
          includeSubagents,
          onProgress: (found, dir) => setScanProgress({ agent: h.name, found: collected.length + found, dir }),
        })
        if (res.error) { needAuth.push(h.name); continue }
        for (const it of res.items) collected.push({ file: it.file, path: `[${h.name}] ${it.path}` })
        skippedEmpty += res.skippedEmpty
        skippedLarge += res.skippedLarge
        skippedUnreadable += res.skippedUnreadable
      }
      collected.sort((a, b) => b.file.lastModified - a.file.lastModified)
      if (!collected.length) {
        setGrabResult({
          name: '全部已绑定目录',
          files: 0,
          records: 0,
          hint: needAuth.length
            ? `以下目录授权已失效，请单独点击它们重新授权：${needAuth.join('、')}`
            : '已授权的目录里未找到新的日志文件。',
        })
        return
      }
      setPendingFilter('')
      setPending({
        agent: `合并抓取（${targets.length - needAuth.length} 个工具）`,
        items: collected,
        selected: new Set(collected.map((_, i) => i)),
        skippedEmpty,
        skippedLarge,
        skippedUnreadable,
      })
      onToast(needAuth.length
        ? `找到 ${collected.length} 个文件（${needAuth.join('、')} 需单独重授权限）`
        : `合并找到 ${collected.length} 个日志文件，请勾选后确认导入`)
    } finally {
      setGrabbing(null)
      setScanProgress(null)
    }
  }

  /** 用户勾选确认后，才真正解析导入选中的文件 */
  async function confirmImport() {
    if (!pending) return
    const current = pending
    const chosen = current.items.filter((_, i) => current.selected.has(i))
    if (!chosen.length) { onToast('请至少勾选一个文件'); return }
    setPending(null)
    const batchLabel = `${current.agent} · ${chosen.length} 个文件`
    const res = await handleFiles(chosen.map(f => f.file), { quiet: true, batchLabel })
    if (res.parsed > 0) {
      setGrabResult({
        name: current.agent,
        files: chosen.length,
        records: res.parsed,
        added: res.added,
        skipped: res.skipped,
        failedFiles: res.failedFiles,
      })
      if (res.added === 0 && res.skipped > 0) {
        onToast(`这批日志已全部导入过（跳过 ${fmtInt(res.skipped)} 条重复），正在打开看板…`)
      } else if (res.skipped > 0) {
        onToast(`新增 ${fmtInt(res.added)} 条，已自动跳过 ${fmtInt(res.skipped)} 条重复，正在打开看板…`)
      } else {
        onToast(`已识别 ${fmtInt(res.parsed)} 条用量，正在打开看板…`)
      }
      setTimeout(onGoDashboard, 700)
    } else {
      setGrabResult({
        name: current.agent,
        files: chosen.length,
        records: 0,
        failedFiles: res.failedFiles,
        canRebind: true,
        hint: res.failedFiles.length
          ? `选中的文件全部读取或解析失败（如文件被占用、损坏或格式不支持）。`
          : '选中的文件里没有解析出用量，请确认它们是含 token/usage 字段的会话日志（部分 .log/.json 可能是普通运行日志或配置）。',
      })
    }
  }

  function togglePending(i: number) {
    setPending(prev => {
      if (!prev) return prev
      const s = new Set(prev.selected)
      if (s.has(i)) s.delete(i); else s.add(i)
      return { ...prev, selected: s }
    })
  }

  function selectPendingByDays(days: number) {
    const cutoff = Date.now() - days * 24 * 3600 * 1000
    setPending(prev => {
      if (!prev) return prev
      const s = new Set<number>()
      prev.items.forEach((it, i) => {
        if (it.file.lastModified >= cutoff) s.add(i)
      })
      return { ...prev, selected: s }
    })
  }

  async function unbindAgent(id: string) {
    await deleteAgentHandle(id)
    setSavedHandles(prev => prev.filter(h => h.id !== id))
    setGrabResult(null)
    onToast('已取消该目录的记忆')
  }

  /** 选择一个长久保存的备份目录并记住（需要读写授权） */
  async function chooseBackupDir() {
    if (!dirApiSupported()) { onToast('当前浏览器不支持记住备份目录'); return }
    const pick = await pickDirectoryDetailed({ mode: 'readwrite', id: 'doubao-backup' })
    if (!pick.ok) {
      if (pick.reason !== 'cancelled') onToast(pick.message)
      return
    }
    const rec: AgentHandle = { id: BACKUP_ID, name: BACKUP_ID, handle: pick.handle, savedAt: Date.now() }
    try {
      await saveAgentHandle(rec)
      setSavedHandles(prev => [...prev.filter(x => x.id !== BACKUP_ID), rec])
      onToast('备份目录已记住，点「备份当前日志」即可保存豆包工作用量')
    } catch {
      onToast('浏览器未能保存备份目录授权，请检查隐私模式或存储权限')
    }
  }

  /** 把豆包工作当前日志复制到备份目录（同名覆盖，保留追加后的最新内容） */
  async function backupDoubaoLogs() {
    const src = savedHandles.find(h => h.name === '豆包工作')
    const dst = savedHandles.find(h => h.id === BACKUP_ID)
    if (!src) { onToast('请先在工具列表里绑定「豆包工作」的日志目录'); return }
    if (!dst) { onToast('请先点「选择备份目录」'); return }
    setBackupBusy(true)
    try {
      let okSrc = await hasPermission(src.handle, 'read')
      if (!okSrc) okSrc = await requestPermission(src.handle, 'read')
      if (!okSrc) { onToast('「豆包工作」源目录授权已失效，请重新绑定'); return }
      let okDst = await hasPermission(dst.handle, 'readwrite')
      if (!okDst) okDst = await requestPermission(dst.handle, 'readwrite')
      if (!okDst) { onToast('备份目录写入授权已失效，请重新选择备份目录'); return }
      const res = await copyLogsToBackup(src.handle, dst.handle, /^saman_frontend_.*\.log$/i)
      if (res.count) {
        const extra = res.failed ? `（另有 ${res.failed} 个失败）` : ''
        onToast(`已备份 ${res.count} 个日志文件${extra}，点击上方「${BACKUP_ID}」即可导入历史`)
      } else if (res.failed) {
        onToast(`备份失败（${res.failed} 个文件读取或写入出错，可能是文件正在被占用）`)
      } else {
        onToast('源目录里暂未找到 saman_frontend_*.log 用量日志')
      }
    } catch (e: any) {
      onToast('备份失败：' + (e?.message || '未知错误'))
    } finally { setBackupBusy(false) }
  }

  async function loadDemo() {
    const recs = makeDemoRecords()
    setRecords(prev => [...prev, ...recs])
    setFiles(prev => [...prev, { name: '演示数据', count: recs.length }])
    await onData(recs, '演示数据')
    onToast(`已载入演示数据 · ${fmtInt(recs.length)} 条`)
    setTimeout(onGoDashboard, 400)
  }

  async function handleFiles(
    input: FileList | File[],
    opts?: { quiet?: boolean; batchLabel?: string }
  ): Promise<{ parsed: number; added: number; skipped: number; failedFiles: string[] }> {
    const arr = Array.from(input).filter(f => /\.(jsonl|json|csv|tsv|log|txt|zstd|zst|db|sqlite|vscdb|ndjson)$/i.test(f.name))
    if (!arr.length) {
      if (!opts?.quiet) onToast('未找到可识别的文件（支持 .jsonl/.json/.csv/.log/.zstd/.zst/.db）')
      return { parsed: 0, added: 0, skipped: 0, failedFiles: [] }
    }
    setParsing(true)
    const added: UsageRecord[] = []
    const stats: FileStat[] = []
    const failedFiles: string[] = []
    try {
      for (let i = 0; i < arr.length; i++) {
        const f = arr[i]
        setParseProgress({ current: i + 1, total: arr.length, fileName: f.name })
        let recs: UsageRecord[] = []
        try {
          const isBinaryName = /\.(zst|zstd|db|sqlite|vscdb)$/i.test(f.name)
          if (!isBinaryName && f.size > 8 * 1024 * 1024) {
            // 大文本日志（Codex 单会话 / 豆包工作前端日志可达数百 MB）流式逐行解析
            recs = await parseLargeTextFile(f)
          } else {
            const ab = await f.arrayBuffer()
            const bytes = new Uint8Array(ab)
            if (isZstd(bytes)) {
              recs = parseZstdLog(bytes)
            } else if (isSQLite(bytes)) {
              recs = await parseSQLiteDB(bytes)
            } else {
              const text = new TextDecoder().decode(bytes)
              recs = parseBillFile(f.name, text)
            }
          }
          if (recs.length) {
            added.push(...recs)
            stats.push({ name: f.name, count: recs.length })
          } else {
            stats.push({ name: f.name, count: 0 })
          }
        } catch (err: any) {
          // 单个文件损坏/锁定/内存不足不中断整批导入
          failedFiles.push(f.name)
          stats.push({ name: f.name, count: 0, error: err?.message || '解析出错' })
        }
        // 大批量文件每解析 10 个让出一次主线程，避免页面卡死和进度条不刷新
        if (arr.length > 10 && i % 10 === 9) {
          await new Promise(resolve => setTimeout(resolve, 0))
        }
      }
      if (!added.length) {
        if (!opts?.quiet) {
          onToast(failedFiles.length
            ? `有 ${failedFiles.length} 个文件解析失败，未提取到有效用量`
            : '文件里没解析出用量。请确认是含 usage/token 字段的会话日志或账单')
        }
        return { parsed: 0, added: 0, skipped: 0, failedFiles }
      }
      setRecords(prev => [...prev, ...added])
      setFiles(prev => [...prev, ...stats])
      const label = opts?.batchLabel || (arr.length === 1 ? arr[0].name : `${arr[0].name} 等 ${arr.length} 个文件`)
      const saveRes = await onData(added, label)
      const addedCount = saveRes ? saveRes.added : added.length
      const skippedCount = saveRes ? saveRes.skipped : 0
      if (!opts?.quiet) {
        const models = new Set(added.map(r => r.model)).size
        if (addedCount === 0 && skippedCount > 0) {
          onToast(`这批日志已全部导入过（跳过 ${fmtInt(skippedCount)} 条重复），正在打开看板…`)
        } else if (skippedCount > 0) {
          onToast(`新增 ${fmtInt(addedCount)} 条（跳过 ${fmtInt(skippedCount)} 条重复）· ${models} 个模型，正在打开看板…`)
        } else {
          onToast(`识别 ${fmtInt(added.length)} 条请求 · ${models} 个模型，正在打开看板…`)
        }
        setTimeout(onGoDashboard, 400)
      }
      return { parsed: added.length, added: addedCount, skipped: skippedCount, failedFiles }
    } catch (e: any) {
      onToast('解析失败：' + (e?.message || '未知错误'))
      return { parsed: added.length, added: 0, skipped: 0, failedFiles }
    } finally {
      setParsing(false)
      setParseProgress(null)
    }
  }

  async function parsePaste() {
    if (!pasteText.trim()) return
    const recs = parseBillFile('pasted.jsonl', pasteText)
    if (!recs.length) { onToast('粘贴内容里没解析出用量'); return }
    setRecords(prev => [...prev, ...recs])
    setFiles(prev => [...prev, { name: '粘贴内容', count: recs.length }])
    const saveRes = await onData(recs, '粘贴内容')
    const addedCount = saveRes ? saveRes.added : recs.length
    const skippedCount = saveRes ? saveRes.skipped : 0
    if (addedCount === 0 && skippedCount > 0) {
      onToast(`粘贴内容已全部导入过（跳过 ${fmtInt(skippedCount)} 条重复），正在打开看板…`)
    } else {
      onToast(`识别 ${fmtInt(recs.length)} 条请求 · ${new Set(recs.map(r => r.model)).size} 个模型，正在打开看板…`)
    }
    setPasteText(''); setShowPaste(false)
    setTimeout(onGoDashboard, 400)
  }

  function clearAll() {
    setRecords([]); setFiles([]); setPasteText('')
    if (batches.length) onClearAll()
    else onToast('已清空')
  }

  const filteredPending = useMemo(() => {
    if (!pending) return []
    const q = pendingFilter.trim().toLowerCase()
    return pending.items
      .map((it, idx) => ({ it, idx }))
      .filter(({ it }) => !q || it.path.toLowerCase().includes(q))
  }, [pending, pendingFilter])

  const selectedBytes = useMemo(() => {
    if (!pending) return 0
    let total = 0
    pending.selected.forEach(i => { total += pending.items[i]?.file.size || 0 })
    return total
  }, [pending])

  const aggs = useMemo(() => aggregate(records, prices, rate), [records, prices, rate])

  const stats = useMemo(() => {
    const totalToken = records.reduce((s, r) => s + r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning, 0)
    const cacheWrite = records.reduce((s, r) => s + r.cacheWrite, 0)
    const sessions = new Set(records.filter(r => r.session).map(r => r.session)).size || (records.length ? 1 : 0)
    const input = records.reduce((s, r) => s + r.input, 0)
    const output = records.reduce((s, r) => s + r.output + r.reasoning, 0)
    const cacheRead = records.reduce((s, r) => s + r.cacheRead, 0)
    const hitRate = cacheRead + input > 0 ? cacheRead / (cacheRead + input) : 0
    // 成本按分项拆开算，统一折算人民币
    let costIn = 0, costOut = 0, costRead = 0, costWrite = 0, costTotal = 0
    for (const r of records) {
      const mp = matchPrice(r.model, prices)
      const c = calcCost(r, mp.price)
      costIn += toCNY({ ...c, total: c.inputCost }, rate)
      costOut += toCNY({ ...c, total: c.outputCost }, rate)
      costRead += toCNY({ ...c, total: c.cacheReadCost }, rate)
      costWrite += toCNY({ ...c, total: c.cacheWriteCost }, rate)
      costTotal += toCNY(c, rate)
    }
    // 输入输出比按「含缓存的总输入 : 输出」口径，与参考站看板一致
    const totalInputForRatio = input + cacheRead + cacheWrite
    const ioRatio = output > 0 ? totalInputForRatio / output : 0
    return { totalToken, cacheWrite, sessions, input, output, cacheRead, hitRate, ioRatio,
             costIn, costOut, costRead, costWrite, costTotal }
  }, [records, prices, rate, aggs])

  const boundAgentCount = savedHandles.filter(h => h.id !== BACKUP_ID).length

  return (
    <div className="flex flex-col gap-4">
      {/* ===== 数据安全提示（放在最前，第一眼看到） ===== */}
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 flex items-start gap-3">
        <div className="w-8 h-8 rounded-lg bg-emerald-100 flex items-center justify-center shrink-0">
          <ShieldCheck size={18} className="text-emerald-700" />
        </div>
        <div className="flex-1">
          <div className="font-bold text-sm text-emerald-900">数据安全：所有内容只留在你的设备上</div>
          <div className="text-[11px] text-emerald-800 mt-0.5 leading-relaxed">
            文件解析、用量统计、价格计算<b>全部在你的浏览器本地完成，不上传、不联网、不经过任何服务器</b>。
            导入的数据只保存在本机浏览器中，随时可清除。请放心使用。
          </div>
        </div>
        <span className="tag !bg-white !border-emerald-200 !text-emerald-700 shrink-0 hidden sm:inline-flex">100% 本地运行</span>
      </div>

      {/* ===== 文件选择区 ===== */}
      <div className="card card-pad">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div>
            <h2 className="text-base font-bold flex items-center gap-2"><FolderOpen size={18} className="text-indigo-600" /> 选择用量日志，自动识别模型与成本</h2>
            <p className="muted text-xs mt-1">自动识别模型与用量，按官方单价计费。</p>
          </div>
          {records.length > 0 && <button className="btn btn-ghost btn-sm shrink-0" onClick={clearAll}><Trash2 size={13} /> 清空</button>}
        </div>

        <input ref={fileRef} type="file" multiple accept=".jsonl,.ndjson,.json,.csv,.tsv,.log,.txt,.zstd,.zst,.db,.sqlite,.vscdb" className="hidden"
          onChange={e => { if (e.target.files) handleFiles(e.target.files); e.target.value = '' }} />
        <input ref={dirRef} type="file" {...{ webkitdirectory: '', directory: '' } as any} multiple className="hidden"
          onChange={e => { handleDirFallback(e.target.files); e.target.value = '' }} />

        <div className={'dropzone mb-0 ' + (dragging ? 'active' : '')}
          onDragOver={e => { e.preventDefault(); setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={e => { e.preventDefault(); setDragging(false); handleFiles(e.dataTransfer.files) }}>
          {parsing ? <Loader2 size={28} className="mx-auto mb-2 text-indigo-500 animate-spin" />
                    : <UploadCloud size={28} className="mx-auto mb-2 text-indigo-500" />}
          <div className="font-semibold text-sm mb-1">
            {parsing && parseProgress
              ? `正在解析 (${parseProgress.current}/${parseProgress.total})：${parseProgress.fileName}`
              : parsing ? '正在解析…' : '拖拽日志文件 / 日志目录到这里'}
          </div>
          <div className="text-[11px] faint mb-3">自动识别模型与用量 · 多平台数据自动合并 · 完成后打开看板</div>

          {/* 主操作：三个入口并排 */}
          <div className="flex items-center justify-center gap-2 flex-wrap">
            <button className="btn btn-primary btn-sm" disabled={parsing} onClick={() => fileRef.current?.click()}>
              <FileText size={14} /> 选择文件
            </button>
            <button className="btn btn-sm" disabled={parsing} onClick={() => openFallbackDirPicker()}>
              <FolderOpen size={14} /> 选择目录
            </button>
            <button className="btn btn-sm" onClick={() => setShowPaste(v => !v)}>
              {showPaste ? '收起文本' : '粘贴文本'}
            </button>
            {/* 路径指引放按钮旁，不用往下翻 */}
            <span className="text-[11px] faint inline-flex items-center gap-1 ml-1" title="常见日志位置：WorkBuddy 在用户目录 .workbuddy/projects，Claude Code 在 .claude/projects">
              <Info size={12} className="text-slate-400" />
              不知道日志在哪？点下方「一键抓取」选工具自动定位
            </span>
          </div>

          {/* 辅助入口：绑定目录、账单、演示 */}
          <div className="flex items-center justify-center gap-2 flex-wrap mt-2.5 pt-2.5 border-t border-dashed border-slate-200">
            <span className="text-[10px] faint mr-1">辅助入口</span>
            <button className="btn btn-ghost btn-sm text-indigo-600" disabled={parsing}
              onClick={() => setShowAutoGrab(v => !v)}>
              <Sparkles size={13} /> 一键抓取 / 绑定常用目录
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setShowBilling(v => !v)}>
              <Database size={13} /> {showBilling ? '收起账单指南' : '账单 / API 导入'}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={loadDemo}>
              <FlaskConical size={13} /> 演示数据
            </button>
          </div>
        </div>

        {showAutoGrab && (
          <div className="mt-3 p-3 rounded-xl border" style={{ borderColor: 'var(--border)', background: 'var(--panel-2)' }}>
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <Sparkles size={15} className="text-indigo-600" />
              <span className="font-bold text-sm">一键抓取本机用量</span>
              <label className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer select-none mr-1"
                title="Claude Code 等工具会把子代理会话放在 subagents 目录中；如统计偏高可关闭">
                <input type="checkbox" className="accent-indigo-600" checked={includeSubagents} onChange={e => setIncludeSubagents(e.target.checked)} />
                含 subagents 子目录
              </label>
              <button className="btn btn-ghost btn-sm !px-2" onClick={() => setShowAutoGrab(false)}><X size={13} /></button>
            </div>
            <p className="text-[11px] muted mb-2.5">
              选择你用的工具，绑定一次日志文件夹，以后点一下就自动重扫。
            </p>
            {/* 彻底解决 Chrome 拦截「无法打开此文件夹，因为其中含有系统文件」 */}
            <div className="mb-3 p-2.5 rounded-lg bg-indigo-50 border border-indigo-200">
              <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-900 mb-1">
                <Sparkles size={13} className="text-indigo-600" /> 推荐方案：一键汇总到桌面目录（彻底避免“含有系统文件”拦截）
              </div>
              <p className="text-[10px] text-indigo-800/90 leading-relaxed mb-2">
                Chrome/Edge 会硬拦截 <code className="mono bg-white/80 px-1 rounded">AppData</code>、用户主目录等受保护路径（弹出「<b>无法打开此文件夹，因为其中含有系统文件</b>」），网页本身无法绕过。
                {isWin ? '双击' : '运行'}本地汇总脚本（纯本地、可查源码、不联网、不碰密钥）把所有工具日志增量复制到 <code className="mono bg-white/80 px-1 rounded">桌面{isWin ? '\\' : '/'}{COLLECT_DIR_NAME}</code>，再绑定这个桌面目录即可永久一键抓取全部工具（含豆包工作历史备份）。
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <button className="btn btn-sm btn-primary !py-1 !text-[11px]" onClick={handleDownloadScript}>
                  <Download size={12} /> 下载{isWin ? ' Windows 脚本 (.bat)' : ' macOS/Linux 脚本 (.sh)'}
                </button>
                <button className="btn btn-sm bg-white !py-1 !text-[11px]" disabled={!!grabbing || parsing} onClick={bindCollectedDir}>
                  <FolderOpen size={12} /> {savedHandles.some(h => h.id === COLLECT_DIR_NAME) ? `重选 ${COLLECT_DIR_NAME}` : `绑定桌面 ${COLLECT_DIR_NAME}`}
                </button>
              </div>
            </div>
            {!dirApiSupported() && (
              <div className="mb-2.5 p-2 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-800 flex items-start gap-1.5">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                <span>
                  当前浏览器环境不支持“记住文件夹”（常见于 Firefox / Safari / 内嵌浏览器 / 非 HTTPS 地址）。
                  点击工具名后会直接打开目录选择器，仍可正常扫描并勾选导入。如需记住目录，建议使用最新版 Chrome 或 Edge。
                </span>
              </div>
            )}

            {/* 扫描 / 解析进度条 */}
            {(scanProgress || (parsing && parseProgress)) && (
              <div className="mb-3 p-2.5 rounded-lg bg-indigo-50 border border-indigo-200 text-xs text-indigo-900">
                <div className="flex items-center gap-2 font-semibold">
                  <Loader2 size={14} className="animate-spin text-indigo-600 shrink-0" />
                  {scanProgress
                    ? <span className="truncate">正在扫描 {scanProgress.agent}… 已找到 {fmtInt(scanProgress.found)} 个文件（{scanProgress.dir}）</span>
                    : parseProgress
                      ? <span className="truncate">正在解析 ({parseProgress.current}/{parseProgress.total})：{parseProgress.fileName}</span>
                      : null}
                </div>
                {parseProgress && (
                  <div className="h-1.5 rounded-full bg-indigo-100 mt-2 overflow-hidden">
                    <div className="h-full bg-indigo-600 transition-all"
                      style={{ width: `${Math.round((parseProgress.current / Math.max(1, parseProgress.total)) * 100)}%` }} />
                  </div>
                )}
              </div>
            )}

            {/* 已绑定的：一点即抓 */}
            {savedHandles.length > 0 && (
              <div className="mb-3">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-[10px] faint">已记住的目录 · 点一下重新抓取</span>
                  {boundAgentCount >= 2 && (
                    <button className="ml-auto text-[11px] font-semibold text-indigo-600 hover:underline flex items-center gap-1 disabled:opacity-50"
                      disabled={!!grabbing || parsing} onClick={grabAllAuthorized}>
                      <RefreshCw size={11} /> 全部重扫（已授权）
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {savedHandles.map(h => {
                    const ag = findAgentByName(h.name)
                    return (
                      <span key={h.id} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white border text-xs">
                        <button className="flex items-center gap-1.5 font-semibold text-indigo-700 disabled:opacity-50"
                          disabled={!!grabbing || parsing} onClick={() => grabFromHandle(h.handle, h.name)}>
                          {grabbing === h.name ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                          {h.name}
                        </button>
                        {ag && (
                          <button className="text-slate-400 hover:text-indigo-600" title="重新选择目录"
                            disabled={!!grabbing || parsing} onClick={() => bindAgent(ag)}>
                            <RotateCcw size={11} />
                          </button>
                        )}
                        <button className="text-slate-400 hover:text-red-500" title="取消记住" onClick={() => unbindAgent(h.id)}><X size={12} /></button>
                      </span>
                    )
                  })}
                </div>
              </div>
            )}

            {/* 抓取结果反馈：明确显示扫到什么，避免“点了没反应” */}
            {grabResult && (
              <div className={'mb-3 p-2.5 rounded-lg border text-xs ' + (grabResult.records > 0 ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800')}>
                <div className="font-bold flex items-center gap-1.5 mb-1">
                  {grabResult.records > 0
                    ? <><CheckCircle2 size={14} /> {grabResult.name} · 抓取成功</>
                    : <><AlertTriangle size={14} /> {grabResult.name} · {grabResult.isError ? '抓取失败' : '未识别到用量'}</>}
                </div>
                <div className="text-[11px]">
                  扫描日志文件 {grabResult.files} 个 · 识别用量 {fmtInt(grabResult.records)} 条
                  {typeof grabResult.added === 'number' && typeof grabResult.skipped === 'number' && grabResult.skipped > 0 && (
                    <span>（新增 {fmtInt(grabResult.added)} 条，跳过重复 {fmtInt(grabResult.skipped)} 条）</span>
                  )}
                </div>
                {grabResult.failedFiles && grabResult.failedFiles.length > 0 && (
                  <div className="text-[11px] mt-1 text-red-700">
                    读取/解析失败 {grabResult.failedFiles.length} 个：{grabResult.failedFiles.slice(0, 3).join('、')}
                    {grabResult.failedFiles.length > 3 ? ' 等' : ''}
                  </div>
                )}
                {grabResult.hint && <div className="text-[11px] mt-1 leading-relaxed break-all">{grabResult.hint}</div>}
                {grabResult.records === 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    {grabResult.canRebind && findAgentByName(grabResult.name) && (
                      <button className="btn btn-sm !py-1 !text-[11px] bg-white" onClick={() => {
                        const ag = findAgentByName(grabResult.name)
                        if (ag) bindAgent(ag)
                      }}>
                        <RotateCcw size={12} /> 重新绑定目录
                      </button>
                    )}
                    {findAgentByName(grabResult.name) && (
                      <button className="btn btn-sm !py-1 !text-[11px] bg-white" onClick={() => copyPath(grabResult.name)}>
                        <Copy size={12} /> 复制默认路径
                      </button>
                    )}
                    <button className="btn btn-sm !py-1 !text-[11px] bg-white" onClick={() => openFallbackDirPicker(grabResult.name)}>
                      <FolderOpen size={12} /> 改用普通目录选择
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* 扫描到的文件确认列表：勾选后才导入 */}
            {pending && (
              <div className="mb-3 p-3 rounded-xl border" style={{ borderColor: 'var(--border)', background: '#fff' }}>
                <div className="flex items-center gap-2 mb-1.5">
                  <FolderOpen size={15} className="text-indigo-600" />
                  <span className="font-bold text-sm">{pending.agent} · 找到 {pending.items.length} 个日志文件</span>
                  <button className="btn btn-ghost btn-sm ml-auto !px-2" onClick={() => setPending(null)}><X size={13} /></button>
                </div>
                {(!!pending.skippedEmpty || !!pending.skippedLarge || !!pending.skippedUnreadable || !!pending.truncated) && (
                  <div className="text-[10px] text-amber-700 bg-amber-50 border border-amber-100 rounded-md px-2 py-1 mb-2">
                    扫描提示：
                    {pending.skippedEmpty ? ` 跳过空文件 ${pending.skippedEmpty} 个` : ''}
                    {pending.skippedLarge ? ` · 跳过超大文件 ${pending.skippedLarge} 个` : ''}
                    {pending.skippedUnreadable ? ` · 无法读取 ${pending.skippedUnreadable} 个` : ''}
                    {pending.truncated ? ' · 文件过多或层级过深，已截断显示前 5000 个' : ''}
                  </div>
                )}
                <div className="flex items-center gap-2 mb-2 flex-wrap">
                  <button className="text-[11px] font-semibold text-indigo-600 hover:underline"
                    onClick={() => setPending(prev => prev ? { ...prev, selected: new Set(prev.items.map((_, i) => i)) } : prev)}>全选</button>
                  <span className="text-slate-300">·</span>
                  <button className="text-[11px] font-semibold text-slate-500 hover:underline"
                    onClick={() => setPending(prev => prev ? { ...prev, selected: new Set() } : prev)}>全不选</button>
                  <span className="text-slate-300">·</span>
                  <button className="text-[11px] font-semibold text-slate-600 hover:text-indigo-600 hover:underline"
                    onClick={() => selectPendingByDays(7)}>近 7 天</button>
                  <span className="text-slate-300">·</span>
                  <button className="text-[11px] font-semibold text-slate-600 hover:text-indigo-600 hover:underline"
                    onClick={() => selectPendingByDays(30)}>近 30 天</button>
                  <span className="text-[11px] faint ml-auto">
                    已选 {pending.selected.size} / {pending.items.length} · {fmtSizeMB(selectedBytes)}
                  </span>
                </div>
                {pending.items.length > 8 && (
                  <div className="relative mb-2">
                    <Search size={13} className="text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      className="input !py-1.5 !pl-8 !text-xs"
                      placeholder="按文件名或子目录筛选…"
                      value={pendingFilter}
                      onChange={e => setPendingFilter(e.target.value)}
                    />
                  </div>
                )}
                <div className="max-h-60 overflow-y-auto border rounded-lg">
                  {filteredPending.length === 0 ? (
                    <div className="p-3 text-center text-[11px] faint">没有匹配「{pendingFilter}」的文件</div>
                  ) : filteredPending.map(({ it, idx }) => {
                    const isDb = /\.(db|sqlite|vscdb)$/i.test(it.file.name)
                    const isBig = it.file.size > 20 * 1024 * 1024
                    return (
                      <label key={idx} className="flex items-center gap-2 px-2.5 py-1.5 border-b border-slate-100 last:border-0 hover:bg-slate-50 cursor-pointer">
                        <input type="checkbox" className="accent-indigo-600 shrink-0" checked={pending.selected.has(idx)} onChange={() => togglePending(idx)} />
                        <span className="flex-1 min-w-0 truncate mono text-[11px]" title={it.path}>{it.path}</span>
                        {isDb && <span className="text-[9px] px-1 py-0.5 rounded bg-indigo-50 text-indigo-700 shrink-0">DB</span>}
                        {isBig && <span className="text-[9px] px-1 py-0.5 rounded bg-amber-50 text-amber-700 shrink-0">大文件</span>}
                        <span className="text-[10px] faint shrink-0 hidden sm:inline">{fmtShortDate(it.file.lastModified)}</span>
                        <span className="text-[10px] faint shrink-0 w-14 text-right">{fmtSizeMB(it.file.size)}</span>
                      </label>
                    )
                  })}
                </div>
                <div className="flex items-center gap-2 mt-2">
                  <button className="btn btn-primary btn-sm" disabled={parsing || pending.selected.size === 0} onClick={confirmImport}>
                    <CheckCircle2 size={14} /> 确认导入 {pending.selected.size} 个文件
                  </button>
                  <button className="btn btn-ghost btn-sm" onClick={() => setPending(null)}>取消</button>
                </div>
              </div>
            )}

            {/* 工具列表：首次绑定 */}
            <div className="text-[10px] faint mb-1.5">{savedHandles.length ? '添加或单独抓取某个工具' : '或单独选择某个工具（AppData 目录会自动走兼容选目录）'}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {CODING_AGENTS.filter(a => a.support === 'direct').map(a => {
                const isBound = savedHandles.some(h => h.name === a.name)
                return (
                  <div key={a.name} className={'flex items-center rounded-lg bg-white border transition ' + (isBound ? 'border-emerald-200' : 'hover:border-indigo-300')}>
                    <button className="flex-1 min-w-0 flex items-center gap-1.5 text-left px-2.5 py-2 text-xs disabled:opacity-50"
                      disabled={!!grabbing || parsing} onClick={() => bindAgent(a)} title={a.fsaRestricted ? '位于 AppData，点击直接走兼容选目录：' + pathHint(a) : '绑定目录：' + pathHint(a)}>
                      <Database size={13} className={isBound ? 'text-emerald-600 shrink-0' : a.fsaRestricted ? 'text-amber-500 shrink-0' : 'text-indigo-500 shrink-0'} />
                      <span className="flex-1 truncate font-medium">{a.name}</span>
                      {isBound && <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 shrink-0">已绑定</span>}
                      {!isBound && a.fsaRestricted && <span className="text-[9px] px-1 py-0.5 rounded bg-amber-50 text-amber-700 shrink-0">兼容</span>}
                    </button>
                    {!a.fsaRestricted && (
                      <button className="shrink-0 px-2 py-2 text-[9px] font-semibold text-slate-600 hover:bg-slate-50 border-l"
                        disabled={!!grabbing || parsing}
                        title="若 Chrome 提示“含有系统文件无法打开”，点此用兼容模式直接选目录"
                        onClick={() => openFallbackDirPicker(a.name)}>直接选</button>
                    )}
                    <button className="shrink-0 px-2 py-2 text-[9px] font-semibold text-indigo-600 hover:bg-indigo-50 border-l"
                      title={'复制路径：' + pathHint(a)} onClick={() => copyPath(a)}>复制路径</button>
                  </div>
                )
              })}
            </div>
            <div className="mt-2 p-2 rounded-lg bg-indigo-50/70 text-[10px] text-slate-600 leading-relaxed">
              <b>找不到文件夹？</b> 点右侧「复制路径」→ 在下面选文件夹的窗口里，把路径粘贴到<b>{isWin ? '顶部地址栏回车' : ' Finder ⌘⇧G 回车'}</b>即可直达（隐藏目录直接翻很难找到）。
              {isWin
                ? <>例如 WorkBuddy 在 <code className="mono bg-white px-1 rounded">%USERPROFILE%\.workbuddy\projects</code>，豆包工作在 <code className="mono bg-white px-1 rounded">%LOCALAPPDATA%\DoubaoWork\User Data\sdk_storage\log</code>（环境变量会自动匹配你的用户名）。</>
                : <>例如 WorkBuddy 在 <code className="mono bg-white px-1 rounded">~/.workbuddy/projects</code>，Codex 在 <code className="mono bg-white px-1 rounded">~/.codex/sessions</code>。</>}
              也可以直接把日志文件拖进上方拖拽区。
            </div>
            {/* 豆包工作专属：日志只留数日，引导备份到长久目录以累积历史 */}
            {dirApiSupported() && (
              <div className="mt-3 p-2.5 rounded-lg border border-amber-200 bg-amber-50/60">
                <div className="flex items-center gap-1.5 text-xs font-bold text-amber-900 mb-1">
                  <Database size={13} /> 豆包工作 · 日志备份（累积历史用量）
                </div>
                <p className="text-[10px] text-amber-800 leading-relaxed mb-2">
                  豆包工作只保留最近几天的用量日志，旧日志会被自动清理。建议选一个固定目录备份，之后点「备份当前日志」把新日志存进去；导入时点上方「{BACKUP_ID}」即可把所有备份一起统计，不会重复计数。
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button className="btn btn-sm !py-1 !text-[11px]" disabled={backupBusy} onClick={chooseBackupDir}>
                    <FolderOpen size={12} /> {savedHandles.some(h => h.id === BACKUP_ID) ? '更换备份目录' : '选择备份目录'}
                  </button>
                  <button className="btn btn-sm btn-primary !py-1 !text-[11px]" disabled={backupBusy || !savedHandles.some(h => h.id === BACKUP_ID)}
                    onClick={backupDoubaoLogs}>
                    {backupBusy ? <Loader2 size={12} className="animate-spin" /> : <Database size={12} />} 备份当前日志
                  </button>
                  {savedHandles.some(h => h.id === BACKUP_ID) && (
                    <span className="text-[10px] text-emerald-700">✓ 备份目录已记住，可在上方「已记住的目录」中导入</span>
                  )}
                </div>
              </div>
            )}
            <p className="text-[10px] faint mt-2 flex items-center gap-1"><Info size={11} /> 需先在本地安装并使用过该工具、产生过用量日志；豆包工作已可直接读取，其余云端 App（ChatGPT 网页版等）请走「API 导入」或账单导出。</p>
          </div>
        )}

        {showBilling && <BillingGuide onToast={onToast} />}

        {showPaste && (
          <div className="mt-3">
            <textarea className="textarea" placeholder={'可直接粘贴 JSONL 日志行或账单 CSV，例如：\n{"type":"function_call","providerData":{"model":"gpt-5","rawUsage":{"prompt_tokens":1200,"completion_tokens":340,"prompt_cache_hit_tokens":800}}}\n…'}
              value={pasteText} onChange={e => setPasteText(e.target.value)} />
            <div className="flex gap-2 mt-2">
              <button className="btn btn-primary btn-sm" onClick={parsePaste} disabled={!pasteText.trim()}><CheckCircle2 size={13} /> 解析文本</button>
              <button className="btn btn-ghost btn-sm" onClick={() => { setPasteText(''); setShowPaste(false) }}><X size={13} /> 取消</button>
            </div>
          </div>
        )}

        {files.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2 items-center">
            <span className="text-[11px] faint">已载入 {files.length} 个来源：</span>
            {files.map((f, i) => (
              <span key={i} className={'tag ' + (f.count ? '' : 'opacity-50')} title={f.name}>
                {f.count ? <CheckCircle2 size={11} className="text-green-600" /> : <AlertTriangle size={11} className="text-amber-500" />}
                {f.name.length > 28 ? f.name.slice(0, 26) + '…' : f.name} · {f.count ? fmtInt(f.count) + ' 条' : '无用量'}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* ===== 已保存的数据批次 ===== */}
      <BatchHistory batches={batches} prices={prices} rate={rate} onRemove={onRemoveBatch} onRename={onRenameBatch} onClearAll={onClearAll} onOpenBatch={onOpenBatch} />

      {/* ===== 常用 Agent 日志位置指南 ===== */}
      <AgentLocations />

      {/* ===== 空状态 ===== */}
      {records.length === 0 && (
        <div className="card card-pad text-center py-14">
          <div className="w-14 h-14 rounded-2xl mx-auto mb-4 flex items-center justify-center" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
            <Activity size={26} />
          </div>
          <h3 className="font-bold mb-1">还没有识别到数据</h3>
          <p className="muted text-sm max-w-lg mx-auto mb-4">
            在上面选择日志文件后，这里会自动识别出用了哪些模型、各消耗多少 token，并按官方价格算费用。
          </p>
          <button className="btn btn-primary" onClick={() => dirRef.current?.click()}><FolderOpen size={15} /> 选择日志目录</button>
        </div>
      )}

      {/* ===== 结果 ===== */}
      {records.length > 0 && (
        <>
          {/* 7 个 KPI */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <Kpi icon={<Zap size={18} />} accent="#4f46e5" label="总 TOKEN" value={fmtCompact(stats.totalToken)}
              sub={`${fmtInt(stats.totalToken)} 枚`} />
            <Kpi icon={<Activity size={18} />} accent="#e0524d" label="活跃（缓存写入）" value={fmtCompact(stats.cacheWrite)}
              sub={`${fmtInt(stats.cacheWrite)} tok`} />
            <Kpi icon={<MessageSquare size={18} />} accent="#0ea5e9" label="会话" value={fmtInt(stats.sessions)}
              sub="个独立会话" />
            <Kpi icon={<Repeat size={18} />} accent="#8b5cf6" label="请求" value={fmtInt(records.length)}
              sub={`${aggs.length} 个模型`} />
            <Kpi icon={<ArrowRight size={18} />} accent="#0891b2" label="输入 / 输出" value={`${stats.ioRatio.toFixed(0)} : 1`}
              sub={`入 ${fmtCompact(stats.input + stats.cacheRead + stats.cacheWrite)} · 出 ${fmtCompact(stats.output)}`} />
            <Kpi icon={<Percent size={18} />} accent="#16a34a" label="缓存命中率" value={`${(stats.hitRate * 100).toFixed(1)}%`}
              sub={`命中 ${fmtCompact(stats.cacheRead)} tok`} />
            <Kpi icon={<Coins size={18} />} accent="#ea580c" label="费用估算" value={fmtMoney(stats.costTotal)}
              sub="按官方单价计算" wide big />
          </div>

          {/* 成本拆分 */}
          <div className="card card-pad">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-bold text-sm flex items-center gap-2"><Coins size={16} className="text-orange-500" /> 成本拆分（输入 / 输出 / 缓存分别计价）</h3>
              <button className="btn btn-ghost btn-sm" onClick={onGoPrices}>价格明细 <ChevronRight size={13} /></button>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <CostCell label="输入" value={stats.costIn} pct={stats.costTotal ? stats.costIn / stats.costTotal : 0} color="#4f46e5" />
              <CostCell label="输出" value={stats.costOut} pct={stats.costTotal ? stats.costOut / stats.costTotal : 0} color="#8b5cf6" />
              <CostCell label="缓存命中" value={stats.costRead} pct={stats.costTotal ? stats.costRead / stats.costTotal : 0} color="#16a34a" />
              <CostCell label="缓存写入" value={stats.costWrite} pct={stats.costTotal ? stats.costWrite / stats.costTotal : 0} color="#e0524d" />
            </div>
            <p className="text-[11px] faint mt-3 flex items-start gap-1">
              <Info size={12} className="mt-0.5 shrink-0" />
              费用按各模型官方单价计算，缓存命中的单价远低于常规输入，故高命中率时费用较低。实际费用以平台账单为准。
            </p>
          </div>

          {/* 逐模型明细 */}
          <div className="card card-pad overflow-x-auto">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-bold text-sm">按模型识别的用量与成本</h3>
              <span className="tag flex gap-1"><ShieldCheck size={11} className="text-green-600" /> 官方单价 · 人民币</span>
            </div>
            <table className="dt">
              <thead>
                <tr>
                  <th>模型 / 厂商</th><th>请求</th><th>输入</th><th>输出</th><th>缓存命中</th>
                  <th>缓存写入</th><th>总 Token</th><th>占比</th><th>单价 入/出/缓</th><th>费用 ¥</th>
                </tr>
              </thead>
              <tbody>
                {aggs.map(a => {
                  const mp = matchPrice(a.model, prices)
                  return (
                    <tr key={a.model}>
                      <td>
                        <div className="font-semibold">{a.model}</div>
                        <div className="text-[11px] faint">{a.vendor}</div>
                      </td>
                      <td>{fmtInt(a.records)}</td>
                      <td>{fmtCompact(a.input)}</td>
                      <td>{fmtCompact(a.output + a.reasoning)}</td>
                      <td>{fmtCompact(a.cacheRead)}</td>
                      <td>{fmtCompact(a.cacheWrite)}</td>
                      <td className="font-semibold">{fmtCompact(a.totalTokens)}</td>
                      <td>{(stats.totalToken ? a.totalTokens / stats.totalToken * 100 : 0).toFixed(1)}%</td>
                      <td className="text-[11px] mono muted">¥{mp.price.input}/{mp.price.output}/{mp.price.cacheRead}</td>
                      <td className="font-bold text-green-700">{fmtMoney(a.costCNY)}</td>
                    </tr>
                  )
                })}
                <tr style={{ background: 'var(--panel-2)' }}>
                  <td className="font-bold">合计</td>
                  <td className="font-bold">{fmtInt(records.length)}</td>
                  <td className="font-bold">{fmtCompact(stats.input)}</td>
                  <td className="font-bold">{fmtCompact(stats.output)}</td>
                  <td className="font-bold">{fmtCompact(stats.cacheRead)}</td>
                  <td className="font-bold">{fmtCompact(stats.cacheWrite)}</td>
                  <td className="font-bold">{fmtCompact(stats.totalToken)}</td>
                  <td>100%</td><td></td>
                  <td className="font-bold text-green-700">{fmtMoney(stats.costTotal)}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="flex justify-end">
            <button className="btn btn-primary" onClick={onGoDashboard}>查看趋势看板 <ArrowRight size={15} /></button>
          </div>
        </>
      )}
    </div>
  )
}

function Kpi({ icon, label, value, sub, accent, wide, big }: any) {
  return (
    <div className={'card card-pad flex items-start gap-3 ' + (wide ? 'col-span-2' : '')}>
      <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0" style={{ background: accent + '18', color: accent }}>{icon}</div>
      <div className="min-w-0">
        <div className="text-xs muted mb-1">{label}</div>
        <div className={'kpi-num font-bold leading-tight ' + (big ? 'text-[26px]' : 'text-[22px]')} style={{ color: accent }}>{value}</div>
        {sub && <div className="text-[11px] faint mt-0.5">{sub}</div>}
      </div>
    </div>
  )
}

function CostCell({ label, value, pct, color }: { label: string; value: number; pct: number; color: string }) {
  return (
    <div className="rounded-xl border border-slate-200 p-3 bg-white">
      <div className="flex items-center justify-between mb-1">
        <span className="text-[11px] muted flex items-center gap-1.5"><span className="w-2 h-2 rounded-full" style={{ background: color }} />{label}</span>
        <span className="text-[10px] faint">{(pct * 100).toFixed(0)}%</span>
      </div>
      <div className="kpi-num font-bold text-base" style={{ color }}>{fmtMoney(value)}</div>
      <div className="h-1.5 rounded-full bg-slate-100 mt-2 overflow-hidden">
        <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct * 100)}%`, background: color }} />
      </div>
    </div>
  )
}

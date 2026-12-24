import { useMemo, useRef, useState, useEffect } from 'react'
import {
  UploadCloud, FolderOpen, FileText, Loader2, CheckCircle2, X, Trash2,
  Coins, Zap, Activity, MessageSquare, Repeat, Percent, ArrowRight,
  Info, AlertTriangle, ShieldCheck, ChevronRight, FlaskConical, Sparkles, RefreshCw, Database,
} from 'lucide-react'
import type { UsageRecord, Price } from '../types'
import { parseBillFile } from '../lib/parsers'
import { matchPrice, calcCost, toCNY, aggregate } from '../lib/pricing'
import { fmtInt, fmtCompact, fmtMoney } from '../lib/format'
import { makeDemoRecords } from '../data/demo'
import { isZstd, isSQLite, parseZstdLog, parseSQLiteDB } from '../lib/binary'
import AgentLocations, { CODING_AGENTS } from './AgentLocations'
import BillingGuide from './BillingGuide'
import BatchHistory from './BatchHistory'
import type { ImportBatch, AgentHandle } from '../lib/storage'
import { saveAgentHandle, loadAgentHandles, deleteAgentHandle } from '../lib/storage'
import { supported as dirApiSupported, pickDirectory, hasPermission, requestPermission, scanDirectory, copyLogsToBackup } from '../lib/dirScan'
import { parseLargeTextFile } from '../lib/streamParse'

interface Props {
  prices: Record<string, Price>
  rate: number
  batches: ImportBatch[]
  onData: (records: UsageRecord[], name?: string) => void
  onToast: (msg: string) => void
  onGoDashboard: () => void
  onGoPrices: () => void
  onRemoveBatch: (id: string) => void
  onRenameBatch: (id: string, name: string) => void
  onClearAll: () => void
  onOpenBatch: (ids: string[]) => void
}

interface FileStat { name: string; count: number }

export default function FileAnalysis({ prices, rate, batches, onData, onToast, onGoDashboard, onGoPrices, onRemoveBatch, onRenameBatch, onClearAll, onOpenBatch }: Props) {
  const [records, setRecords] = useState<UsageRecord[]>([])
  const [files, setFiles] = useState<FileStat[]>([])
  const [parsing, setParsing] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [showPaste, setShowPaste] = useState(false)
  const [showBilling, setShowBilling] = useState(false)
  const [showAutoGrab, setShowAutoGrab] = useState(false)
  const [savedHandles, setSavedHandles] = useState<AgentHandle[]>([])
  const [grabbing, setGrabbing] = useState<string | null>(null)
  const [grabResult, setGrabResult] = useState<{ name: string; files: number; records: number; hint?: string } | null>(null)
  // 扫描到的文件列表，等用户勾选确认后再导入
  const [pending, setPending] = useState<{ agent: string; items: Array<{ file: File; path: string }>; selected: Set<number> } | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const dirRef = useRef<HTMLInputElement>(null)

  // 载入已授权的 Agent 目录
  useEffect(() => { loadAgentHandles().then(setSavedHandles) }, [])

  /** 首次：选一个 Agent → 弹系统目录选择器 → 记住句柄 */
  async function bindAgent(agent: { name: string; path: string }) {
    if (!dirApiSupported()) {
      onToast('当前浏览器不支持记住目录，请用「选择日志目录」按钮')
      dirRef.current?.click()
      return
    }
    onToast(`请在弹窗中选 ${agent.name} 的日志文件夹（可点右侧"复制路径"粘贴到地址栏）`)
    const handle = await pickDirectory()
    if (!handle) return
    const id = agent.name
    const rec: AgentHandle = { id, name: agent.name, handle, savedAt: Date.now() }
    await saveAgentHandle(rec)
    setSavedHandles(prev => [...prev.filter(h => h.id !== id), rec])
    onToast(`已记住 ${agent.name} 的目录，正在扫描…`)
    await grabFromHandle(handle, agent.name)
  }

  /** 一键重扫某个已授权 Agent 的目录：先列出文件让用户确认 */
  async function grabFromHandle(handle: FileSystemDirectoryHandle, name: string) {
    setGrabbing(name)
    setGrabResult(null)
    setPending(null)
    try {
      let ok = await hasPermission(handle)
      if (!ok) ok = await requestPermission(handle)
      if (!ok) {
        setGrabResult({ name, files: 0, records: 0, hint: '目录授权已失效，请删除后重新绑定' })
        return
      }
      // 按修改时间倒序，最新的在前
      const found = (await scanDirectory(handle)).sort((a, b) => b.file.lastModified - a.file.lastModified)
      if (!found.length) {
        setGrabResult({ name, files: 0, records: 0, hint: '这个文件夹里没有找到用量日志。请确认选的是该工具专门存放 .jsonl 会话日志的目录（不是文档或安装目录）。' })
        return
      }
      // 默认全选，弹出确认列表（不自动导入）
      setPending({ agent: name, items: found, selected: new Set(found.map((_, i) => i)) })
      onToast(`找到 ${found.length} 个日志文件，请勾选后确认导入`)
    } catch (e: any) {
      setGrabResult({ name, files: 0, records: 0, hint: '读取目录时出错：' + (e?.message || '未知错误') })
    } finally {
      setGrabbing(null)
    }
  }

  /** 用户勾选确认后，才真正解析导入选中的文件 */
  async function confirmImport() {
    if (!pending) return
    const chosen = pending.items.filter((_, i) => pending.selected.has(i))
    if (!chosen.length) { onToast('请至少勾选一个文件'); return }
    setPending(null)
    const n = await handleFiles(chosen.map(f => f.file), { quiet: true })
    if (n > 0) {
      setGrabResult({ name: pending.agent, files: chosen.length, records: n })
      onToast(`已识别 ${fmtInt(n)} 条用量，正在打开看板…`)
      setTimeout(onGoDashboard, 700)
    } else {
      setGrabResult({ name: pending.agent, files: chosen.length, records: 0, hint: '选中的文件没有解析出用量，请确认是含 token/usage 字段的会话日志。' })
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

  async function unbindAgent(id: string) {
    await deleteAgentHandle(id)
    setSavedHandles(prev => prev.filter(h => h.id !== id))
    setGrabResult(null)
    onToast('已取消该目录的记忆')
  }

  /** 把 ~/.workbuddy/projects 转成可粘贴到文件夹地址栏的 Windows 路径提示 */
  function pathHint(p: string): string {
    let s = p.replace(/（.*$/, '').trim()
    // ~/ 开头或 AppData 等相对路径，都补上用户主目录，保证复制到地址栏可直接打开
    if (s.startsWith('~/') || /^(AppData|Documents|Desktop|Downloads)\//i.test(s)) {
      s = 'C:\\Users\\你的用户名\\' + s.replace(/^~\//, '')
    }
    return s.replace(/\//g, '\\')
  }

  function copyPath(p: string) {
    const text = pathHint(p)
    navigator.clipboard?.writeText(text).then(
      () => onToast('路径已复制，粘贴到文件夹窗口顶部地址栏即可直达'),
      () => onToast('复制失败，请手动记下路径：' + text)
    )
  }

  const BACKUP_ID = '豆包工作备份目录'

  /** 选择一个长久保存的备份目录并记住（需要读写授权） */
  async function chooseBackupDir() {
    if (!dirApiSupported()) { onToast('当前浏览器不支持记住备份目录'); return }
    const h = await pickDirectory('readwrite')
    if (!h) return
    const rec: AgentHandle = { id: BACKUP_ID, name: BACKUP_ID, handle: h, savedAt: Date.now() }
    await saveAgentHandle(rec)
    setSavedHandles(prev => [...prev.filter(x => x.id !== BACKUP_ID), rec])
    onToast('备份目录已记住，点「备份当前日志」即可保存豆包工作用量')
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
      let okDst = await hasPermission(dst.handle, 'readwrite')
      if (!okDst) okDst = await requestPermission(dst.handle, 'readwrite')
      if (!okSrc || !okDst) { onToast('目录授权已失效，请重新绑定'); return }
      const res = await copyLogsToBackup(src.handle, dst.handle, /^saman_frontend_.*\.log$/)
      if (res.count) onToast(`已备份 ${res.count} 个日志文件，导入「豆包工作备份目录」即可累积历史`)
      else onToast('源目录里暂未找到 saman_frontend_*.log 用量日志')
    } catch (e: any) {
      onToast('备份失败：' + (e?.message || '未知错误'))
    } finally { setBackupBusy(false) }
  }

  function loadDemo() {
    const recs = makeDemoRecords()
    setRecords(prev => [...prev, ...recs])
    setFiles(prev => [...prev, { name: '演示数据', count: recs.length }])
    onData(recs, '演示数据')
    onToast(`已载入演示数据 · ${fmtInt(recs.length)} 条`)
    setTimeout(onGoDashboard, 400)
  }

  async function handleFiles(input: FileList | File[], opts?: { quiet?: boolean }): Promise<number> {
    const arr = Array.from(input).filter(f => /\.(jsonl|json|csv|tsv|log|txt|zstd|zst|db|sqlite|vscdb|ndjson)$/i.test(f.name))
    if (!arr.length) { if (!opts?.quiet) onToast('未找到可识别的文件（支持 .jsonl/.json/.csv/.zstd/.zst/.db）'); return 0 }
    setParsing(true)
    try {
      const added: UsageRecord[] = []
      const stats: FileStat[] = []
      for (const f of arr) {
        let recs: UsageRecord[] = []
        const isBinaryName = /\.(zst|zstd|db|sqlite|vscdb)$/i.test(f.name)
        if (!isBinaryName && f.size > 8 * 1024 * 1024) {
          // 大文本日志（Codex 单会话可到数百 MB）流式逐行解析，避免整读爆内存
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
      }
      if (!added.length) {
        if (!opts?.quiet) onToast('文件里没解析出用量。请确认是含 usage/token 字段的会话日志或账单')
      } else {
        setRecords(prev => [...prev, ...added])
        setFiles(prev => [...prev, ...stats])
        const label = arr.length === 1 ? arr[0].name : `${arr[0].name} 等 ${arr.length} 个文件`
        onData(added, label)
        if (!opts?.quiet) {
          const models = new Set(added.map(r => r.model)).size
          onToast(`识别 ${fmtInt(added.length)} 条请求 · ${models} 个模型，正在打开看板…`)
          setTimeout(onGoDashboard, 400)
        }
      }
      return added.length
    } catch (e: any) {
      onToast('解析失败：' + (e?.message || '未知错误'))
      return 0
    } finally {
      setParsing(false)
    }
  }

  function parsePaste() {
    if (!pasteText.trim()) return
    const recs = parseBillFile('pasted.jsonl', pasteText)
    if (!recs.length) { onToast('粘贴内容里没解析出用量'); return }
    setRecords(prev => [...prev, ...recs])
    setFiles(prev => [...prev, { name: '粘贴内容', count: recs.length }])
    onData(recs, '粘贴内容')
    onToast(`识别 ${fmtInt(recs.length)} 条请求 · ${new Set(recs.map(r => r.model)).size} 个模型，正在打开看板…`)
    setPasteText(''); setShowPaste(false)
    setTimeout(onGoDashboard, 400)
  }

  function clearAll() {
    setRecords([]); setFiles([]); setPasteText('')
    if (batches.length) onClearAll()
    else onToast('已清空')
  }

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

        <input ref={fileRef} type="file" multiple accept=".jsonl,.ndjson,.json,.csv,.tsv,.log,.txt,.zstd,.db,.sqlite,.vscdb" className="hidden"
          onChange={e => { if (e.target.files) handleFiles(e.target.files); e.target.value = '' }} />
        <input ref={dirRef} type="file" {...{ webkitdirectory: '', directory: '' } as any} multiple className="hidden"
          onChange={e => { if (e.target.files) handleFiles(e.target.files); e.target.value = '' }} />

        <div className={'dropzone mb-0 ' + (dragging ? 'active' : '')}
          onDragOver={e => { e.preventDefault(); setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={e => { e.preventDefault(); setDragging(false); handleFiles(e.dataTransfer.files) }}>
          {parsing ? <Loader2 size={28} className="mx-auto mb-2 text-indigo-500 animate-spin" />
                    : <UploadCloud size={28} className="mx-auto mb-2 text-indigo-500" />}
          <div className="font-semibold text-sm mb-1">{parsing ? '正在解析…' : '拖拽日志文件 / 日志目录到这里'}</div>
          <div className="text-[11px] faint mb-3">自动识别模型与用量 · 多平台数据自动合并 · 完成后打开看板</div>

          {/* 主操作：三个入口并排 */}
          <div className="flex items-center justify-center gap-2 flex-wrap">
            <button className="btn btn-primary btn-sm" disabled={parsing} onClick={() => fileRef.current?.click()}>
              <FileText size={14} /> 选择文件
            </button>
            <button className="btn btn-sm" disabled={parsing} onClick={() => dirRef.current?.click()}>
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
            <div className="flex items-center gap-2 mb-1">
              <Sparkles size={15} className="text-indigo-600" />
              <span className="font-bold text-sm">一键抓取本机用量</span>
              <button className="btn btn-ghost btn-sm ml-auto !px-2" onClick={() => setShowAutoGrab(false)}><X size={13} /></button>
            </div>
            <p className="text-[11px] muted mb-3">
              选择你用的工具 → 选中它的日志文件夹 → 以后点一下就自动重扫，不用再找文件。
            </p>
            {!dirApiSupported() && (
              <p className="text-[11px] text-amber-600 mb-2">当前浏览器不支持“记住文件夹”，点下方工具后会打开选文件窗口，每次需手动选一次目录。</p>
            )}
            {/* 已绑定的：一点即抓 */}
            {savedHandles.length > 0 && (
              <div className="mb-3">
                <div className="text-[10px] faint mb-1.5">已记住的目录 · 点一下重新抓取</div>
                <div className="flex flex-wrap gap-2">
                  {savedHandles.map(h => (
                    <span key={h.id} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white border text-xs">
                      <button className="flex items-center gap-1.5 font-semibold text-indigo-700 disabled:opacity-50"
                        disabled={!!grabbing || parsing} onClick={() => grabFromHandle(h.handle, h.name)}>
                        {grabbing === h.name ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                        {h.name}
                      </button>
                      <button className="text-slate-400 hover:text-red-500" title="取消记住" onClick={() => unbindAgent(h.id)}><X size={12} /></button>
                    </span>
                  ))}
                </div>
              </div>
            )}
            {/* 抓取结果反馈：明确显示扫到什么，避免“点了没反应” */}
            {grabResult && (
              <div className={'mb-3 p-2.5 rounded-lg border text-xs ' + (grabResult.records > 0 ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800')}>
                <div className="font-bold flex items-center gap-1.5 mb-1">
                  {grabResult.records > 0 ? <><CheckCircle2 size={14} /> {grabResult.name} · 抓取成功</> : <><AlertTriangle size={14} /> {grabResult.name} · 未识别到用量</>}
                </div>
                <div className="text-[11px]">扫描日志文件 {grabResult.files} 个 · 识别用量 {fmtInt(grabResult.records)} 条</div>
                {grabResult.hint && <div className="text-[11px] mt-1 leading-relaxed">{grabResult.hint}</div>}
              </div>
            )}
            {/* 扫描到的文件确认列表：勾选后才导入 */}
            {pending && (
              <div className="mb-3 p-3 rounded-xl border" style={{ borderColor: 'var(--border)', background: '#fff' }}>
                <div className="flex items-center gap-2 mb-2">
                  <FolderOpen size={15} className="text-indigo-600" />
                  <span className="font-bold text-sm">{pending.agent} · 找到 {pending.items.length} 个日志文件</span>
                  <button className="btn btn-ghost btn-sm ml-auto !px-2" onClick={() => setPending(null)}><X size={13} /></button>
                </div>
                <p className="text-[11px] muted mb-2">勾选要导入的文件（默认全选），确认后才会解析。取消勾选可排除不需要的日志。</p>
                <div className="flex items-center gap-2 mb-2">
                  <button className="text-[11px] font-semibold text-indigo-600 hover:underline"
                    onClick={() => setPending(prev => prev ? { ...prev, selected: new Set(prev.items.map((_, i) => i)) } : prev)}>全选</button>
                  <span className="text-slate-300">·</span>
                  <button className="text-[11px] font-semibold text-slate-500 hover:underline"
                    onClick={() => setPending(prev => prev ? { ...prev, selected: new Set() } : prev)}>全不选</button>
                  <span className="text-[11px] faint ml-auto">已选 {pending.selected.size} / {pending.items.length}</span>
                </div>
                <div className="max-h-56 overflow-y-auto border rounded-lg">
                  {pending.items.map((it, i) => (
                    <label key={i} className="flex items-center gap-2 px-2.5 py-1.5 border-b border-slate-100 last:border-0 hover:bg-slate-50 cursor-pointer">
                      <input type="checkbox" className="accent-indigo-600" checked={pending.selected.has(i)} onChange={() => togglePending(i)} />
                      <span className="flex-1 min-w-0 truncate mono text-[11px]" title={it.path}>{it.path}</span>
                      <span className="text-[10px] faint shrink-0">{(it.file.size / 1024 / 1024).toFixed(1)} MB</span>
                    </label>
                  ))}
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
            <div className="text-[10px] faint mb-1.5">{savedHandles.length ? '添加其他工具' : '选择你使用的工具（首次需选一次文件夹）'}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {CODING_AGENTS.filter(a => a.support === 'direct').map(a => (
                <div key={a.name} className="flex items-center rounded-lg bg-white border hover:border-indigo-300 transition">
                  <button className="flex-1 min-w-0 flex items-center gap-2 text-left px-2.5 py-2 text-xs"
                    disabled={!!grabbing || parsing} onClick={() => bindAgent(a)} title={'目录：' + pathHint(a.path)}>
                    <Database size={13} className="text-emerald-600 shrink-0" />
                    <span className="flex-1 truncate font-medium">{a.name}</span>
                  </button>
                  <button className="shrink-0 px-2 py-2 text-[9px] font-semibold text-indigo-600 hover:bg-indigo-50 border-l"
                    title={'复制路径：' + pathHint(a.path)} onClick={() => copyPath(a.path)}>复制路径</button>
                </div>
              ))}
            </div>
            <div className="mt-2 p-2 rounded-lg bg-indigo-50/70 text-[10px] text-slate-600 leading-relaxed">
              <b>找不到文件夹？</b> 点右侧「复制路径」→ 在下面选文件夹的窗口里，把路径粘贴到<b>顶部地址栏</b>回车即可直达（AppData 是隐藏目录，直接翻很难找到）。例如 WorkBuddy 在 <code className="mono bg-white px-1 rounded">C:\Users\你的用户名\.workbuddy\projects</code>，豆包工作在 <code className="mono bg-white px-1 rounded">C:\Users\你的用户名\AppData\Local\DoubaoWork\User Data\sdk_storage\log</code>。也可以直接把日志文件拖进上方拖拽区。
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

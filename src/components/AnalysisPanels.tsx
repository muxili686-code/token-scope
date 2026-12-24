import { useMemo, useState } from 'react'
import { Search, ChevronDown, ChevronUp, Info, Activity, CalendarDays, BarChart3, Eye, EyeOff } from 'lucide-react'
import type { UsageRecord } from '../types'
import { fmtInt, fmtCompact } from '../lib/format'
import { stableColor } from './Charts'

const tok = (r: UsageRecord) => r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  const i = (sorted.length - 1) * p
  const lo = Math.floor(i), hi = Math.ceil(i)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo)
}

/** 深色深浅：value/max → 颜色 */
function heatColor(v: number, max: number): string {
  if (v <= 0 || max <= 0) return '#f1f5f9'
  const t = Math.min(1, v / max)
  // 从浅到深的靛蓝
  const stops = [
    [224, 231, 255], [199, 210, 254], [165, 180, 252], [129, 140, 248], [99, 102, 241], [67, 56, 202],
  ]
  const pos = t * (stops.length - 1)
  const a = Math.floor(pos), b = Math.min(stops.length - 1, a + 1)
  const f = pos - a
  const c = stops[a].map((x, i) => Math.round(x + (stops[b][i] - x) * f))
  return `rgb(${c[0]},${c[1]},${c[2]})`
}

// ============ 工作空间活跃分布 ============
export function WorkspaceDistribution({ records }: { records: UsageRecord[] }) {
  const [mode, setMode] = useState<'session' | 'workspace'>('session')
  const [q, setQ] = useState('')
  const [sortBy, setSortBy] = useState<'tokens' | 'sessions'>('tokens')
  const [expanded, setExpanded] = useState(false)
  const [showTitle, setShowTitle] = useState(true) // 会话：中文标题 / 原始编码 切换
  const DEFAULT_ROWS = 5 // 默认显示行数，与右侧日分布热力图高度协调

  const rows = useMemo(() => {
    const map = new Map<string, { name: string; title?: string; tokens: number; sessions: Set<string>; req: number }>()
    for (const r of records) {
      const key = mode === 'session'
        ? (r.session || '未标记会话')
        : (r.tag || '未标记工作空间')
      if (!map.has(key)) map.set(key, { name: key, title: r.sessionTitle, tokens: 0, sessions: new Set(), req: 0 })
      const row = map.get(key)!
      row.tokens += tok(r)
      row.req++
      if (r.session) row.sessions.add(r.session)
    }
    const total = [...map.values()].reduce((s, r) => s + r.tokens, 0) || 1
    return [...map.values()]
      .map(r => ({ ...r, sessionsCount: r.sessions.size, share: r.tokens / total }))
      .filter(r => r.name.toLowerCase().includes(q.toLowerCase()) || (r.title || '').toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => sortBy === 'tokens' ? b.tokens - a.tokens : b.sessionsCount - a.sessionsCount)
      .slice(0, 20)
  }, [records, mode, q, sortBy])

  // 每天活跃条（全局时间跨度分 20 段）
  const buckets = useMemo(() => {
    const ts = records.map(r => r.ts).filter(t => t > 0)
    if (!ts.length) return { min: 0, max: 1 }
    return { min: Math.min(...ts), max: Math.max(...ts) }
  }, [records])
  const activity = useMemo(() => {
    const map = new Map<string, number[]>()
    const N = 20
    for (const r of records) {
      const key = mode === 'session' ? (r.session || '未标记会话') : (r.tag || '未标记工作空间')
      if (!map.has(key)) map.set(key, new Array(N).fill(0))
      const arr = map.get(key)!
      const span = Math.max(1, buckets.max - buckets.min)
      const idx = Math.min(N - 1, Math.max(0, Math.floor(((r.ts - buckets.min) / span) * N)))
      arr[idx] += tok(r)
    }
    return map
  }, [records, mode, buckets])

  const maxBucket = useMemo(() => {
    let m = 0
    for (const arr of activity.values()) for (const v of arr) if (v > m) m = v
    return m
  }, [activity])

  return (
    <div className="card card-pad">
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <h3 className="font-bold text-sm flex items-center gap-2 mr-auto"><Activity size={16} className="text-indigo-600" /> 工作空间活跃分布</h3>
        <div className="flex rounded-lg border border-slate-200 overflow-hidden">
          <button className={'px-3 py-1.5 text-xs font-semibold ' + (mode === 'session' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600')}
            onClick={() => setMode('session')}>按会话</button>
          <button className={'px-3 py-1.5 text-xs font-semibold ' + (mode === 'workspace' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600')}
            onClick={() => setMode('workspace')}>按工作空间</button>
        </div>
        {mode === 'session' && (
          <button className="btn btn-sm flex items-center gap-1" onClick={() => setShowTitle(v => !v)}
            title={showTitle ? '点击显示原始会话编码' : '点击显示中文标题'}>
            {showTitle ? <Eye size={13} /> : <EyeOff size={13} />}
            {showTitle ? '中文标题' : '原始编码'}
          </button>
        )}
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-2 text-slate-400" />
          <input className="input !w-40 !pl-7 !py-1.5 !text-xs" placeholder="搜索…" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <button className="btn btn-sm flex items-center gap-1" onClick={() => setSortBy(sortBy === 'tokens' ? 'sessions' : 'tokens')}>
          按{sortBy === 'tokens' ? 'Token' : '会话数'} <ChevronDown size={12} />
        </button>
      </div>

      {rows.length === 0 ? (
        <div className="text-center text-xs faint py-8">没有可显示的数据</div>
      ) : (
        <div className="space-y-1">
          {(expanded ? rows : rows.slice(0, DEFAULT_ROWS)).map((row, i) => {
            const arr = activity.get(row.name) || []
            const useTitle = mode === 'session' && showTitle && row.title
            const label = useTitle ? row.title! : row.name
            const subLabel = mode === 'session' && useTitle
              ? `${row.sessionsCount} 会话 · ${fmtInt(row.req)} 次 · ${row.name.slice(0, 8)}`
              : `${row.sessionsCount} 会话 · ${fmtInt(row.req)} 次`
            return (
              <div key={row.name} className="flex items-center gap-3 py-1.5 rounded-lg hover:bg-slate-50 px-1.5">
                <span className="w-6 text-[11px] faint mono shrink-0">{String(i + 1).padStart(2, '0')}</span>
                <div className="w-[150px] md:w-[210px] shrink-0 min-w-0">
                  <div className="font-semibold text-xs truncate" title={row.title ? `${row.title} · ${row.name}` : row.name}>
                    {label.length > 26 ? label.slice(0, 24) + '…' : label}
                  </div>
                  <div className="text-[10px] faint truncate" title={subLabel}>{subLabel}</div>
                </div>
                <div className="w-[88px] shrink-0 text-right">
                  <div className="font-bold text-xs kpi-num">{fmtCompact(row.tokens)}</div>
                  <div className="text-[10px] faint">{(row.share * 100).toFixed(1)}%</div>
                </div>
                <div className="flex-1 h-4 flex items-center gap-[1px] min-w-0">
                  {arr.map((v, j) => <div key={j} className="h-3 flex-1 rounded-[2px]" style={{ background: heatColor(v, maxBucket) }} title={`${fmtCompact(v)} tok`} />)}
                </div>
                <span className="tag !text-[10px] shrink-0">{fmtInt(row.sessionsCount)} 会话</span>
              </div>
            )
          })}
        </div>
      )}
      {rows.length > DEFAULT_ROWS && (
        <button className="w-full mt-2 py-1.5 rounded-lg text-[11px] font-semibold text-indigo-600 hover:bg-indigo-50 flex items-center justify-center gap-1"
          onClick={() => setExpanded(v => !v)}>
          {expanded ? <>收起 <ChevronUp size={13} /></> : <>展开全部 {rows.length} 项 <ChevronDown size={13} /></>}
        </button>
      )}
      <p className="text-[10px] faint mt-2 flex items-center gap-1"><Info size={11} /> 按 Token 或会话数排序，色块表示各时段活跃强度；共 {rows.length} 项</p>
    </div>
  )
}

// ============ 日分布（日期 × 小时热力图） ============
export function DailyHeatmap({ records }: { records: UsageRecord[] }) {
  const data = useMemo(() => {
    const cell = new Map<string, number>()
    const dayTotal = new Map<string, number>()
    for (const r of records) {
      if (!r.ts) continue
      const d = new Date(r.ts)
      const day = `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`
      const h = d.getHours()
      const k = `${day}|${h}`
      const v = tok(r)
      cell.set(k, (cell.get(k) || 0) + v)
      dayTotal.set(day, (dayTotal.get(day) || 0) + v)
    }
    const days = [...dayTotal.keys()].sort((a, b) => {
      const [am, ad] = a.split('-').map(Number), [bm, bd] = b.split('-').map(Number)
      return am - bm || ad - bd
    }).slice(-14).reverse()
    const hours = Array.from({ length: 24 }, (_, i) => i)
    const segments = [
      { label: '凌晨 0-8', from: 0, to: 8 },
      { label: '上午 8-12', from: 8, to: 12 },
      { label: '下午 12-18', from: 12, to: 18 },
      { label: '晚间 18-24', from: 18, to: 24 },
    ]
    const grand = [...dayTotal.values()].reduce((s, v) => s + v, 0) || 1
    const segStats = segments.map(s => {
      let sum = 0
      for (const [k, v] of cell) {
        const h = Number(k.split('|')[1])
        if (h >= s.from && h < s.to) sum += v
      }
      return { ...s, pct: sum / grand * 100 }
    })
    return { days, hours, cell, segStats }
  }, [records])

  const maxCell = useMemo(() => {
    let m = 0
    for (const v of data.cell.values()) if (v > m) m = v
    return m
  }, [data])

  return (
    <div className="card card-pad">
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-bold text-sm flex items-center gap-2"><CalendarDays size={16} className="text-sky-600" /> 日分布 · 活跃时段</h3>
        <span className="tag">近 {data.days.length} 天 · 按小时</span>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-4">
        {data.segStats.map(s => (
          <div key={s.label} className="rounded-lg bg-slate-50 border border-slate-100 px-3 py-2">
            <div className="text-[11px] muted">{s.label}</div>
            <div className="font-bold text-base kpi-num">{s.pct.toFixed(1)}%</div>
            <div className="h-1.5 rounded-full bg-slate-200 mt-1.5 overflow-hidden">
              <div className="h-full rounded-full" style={{ width: `${Math.min(100, s.pct)}%`, background: 'linear-gradient(90deg,#a5b4fc,#4f46e5)' }} />
            </div>
          </div>
        ))}
      </div>
      {data.days.length === 0 ? (
        <div className="text-center text-xs faint py-8">没有带时间的用量数据</div>
      ) : (
        <div className="overflow-x-auto">
          <div className="min-w-[720px]">
            <div className="flex items-center gap-[2px] mb-1 pl-11">
              {data.hours.map(h => <div key={h} className="flex-1 text-center text-[9px] faint">{h % 2 === 0 ? h : ''}</div>)}
            </div>
            {data.days.map(day => (
              <div key={day} className="flex items-center gap-[2px] mb-[2px]">
                <div className="w-10 text-[10px] faint mono shrink-0">{day}</div>
                {data.hours.map(h => {
                  const v = data.cell.get(`${day}|${h}`) || 0
                  return <div key={h} className="flex-1 h-4 rounded-[2px]" style={{ background: heatColor(v, maxCell) }} title={`${day} ${h}:00 · ${fmtCompact(v)} tok`} />
                })}
              </div>
            ))}
          </div>
        </div>
      )}
      <p className="text-[10px] faint mt-3 flex items-center gap-1"><Info size={11} /> 颜色越深表示该时段用量越大，鼠标悬停可看具体数值</p>
    </div>
  )
}

// ============ 单次请求大小分布（模型 ridgeline） ============
export function RequestSizeDistribution({ records }: { records: UsageRecord[] }) {
  const models = useMemo(() => {
    const map = new Map<string, number[]>()
    for (const r of records) {
      if (!map.has(r.model)) map.set(r.model, [])
      map.get(r.model)!.push(tok(r))
    }
    const all = [...map.entries()].map(([name, arr]) => {
      const s = [...arr].sort((a, b) => a - b)
      return { name, count: arr.length, p50: percentile(s, 0.5), p90: percentile(s, 0.9), max: s[s.length - 1], arr: s }
    }).sort((a, b) => b.count - a.count).slice(0, 6)
    return all
  }, [records])

  const globalP50 = useMemo(() => {
    const all = records.map(tok).sort((a, b) => a - b)
    return percentile(all, 0.5)
  }, [records])

  /** 生成平滑密度曲线路径 */
  function densityPath(arr: number[], width: number, height: number): { d: string; x50: number; x90: number; scaleMax: number } {
    if (!arr.length) return { d: '', x50: 0, x90: 0, scaleMax: 1 }
    const p90 = percentile(arr, 0.9)
    const scaleMax = Math.max(1, p90 * 1.25, percentile(arr, 0.5) * 2)
    const BINS = 40
    const bins = new Array(BINS).fill(0)
    for (const v of arr) {
      const idx = Math.min(BINS - 1, Math.floor((v / scaleMax) * BINS))
      bins[Math.max(0, idx)]++
    }
    // 移动平均平滑
    const sm = bins.map((_, i) => {
      let s = 0, n = 0
      for (let k = -2; k <= 2; k++) { const j = i + k; if (j >= 0 && j < BINS) { s += bins[j]; n++ } }
      return s / n
    })
    const peak = Math.max(...sm, 1)
    const pts = sm.map((v, i) => ({ x: (i / (BINS - 1)) * width, y: height - (v / peak) * (height * 0.92) }))
    let d = `M 0 ${height} L ${pts[0].x} ${pts[0].y}`
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1], cur = pts[i]
      const mx = (prev.x + cur.x) / 2
      d += ` Q ${prev.x} ${prev.y} ${mx} ${(prev.y + cur.y) / 2}`
    }
    d += ` L ${width} ${pts[pts.length - 1].y} L ${width} ${height} Z`
    return { d, x50: (percentile(arr, 0.5) / scaleMax) * width, x90: (percentile(arr, 0.9) / scaleMax) * width, scaleMax }
  }

  const W = 460, H = 34
  const [hover, setHover] = useState<{ model: string; x: number; tok: number } | null>(null)

  return (
    <div className="card card-pad">
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-bold text-sm flex items-center gap-2"><BarChart3 size={16} className="text-emerald-600" /> 单次请求大小分布</h3>
        <span className="tag">TOP {models.length} 模型 · 共 {fmtInt(records.length)} 次</span>
      </div>
      {models.length === 0 ? (
        <div className="text-center text-xs faint py-8">没有请求数据</div>
      ) : (
        <div className="space-y-1.5">
          {models.map(m => {
            const g = densityPath(m.arr, W, H)
            const color = stableColor(m.name)
            return (
              <div key={m.name} className="flex items-center gap-3 py-1 border-b border-slate-50 last:border-0">
                <div className="w-[130px] md:w-[160px] shrink-0 min-w-0">
                  <div className="font-semibold text-xs truncate" title={m.name} style={{ color }}>{m.name}</div>
                  <div className="text-[10px] faint">{fmtInt(m.count)} 次</div>
                </div>
                <div className="w-[110px] shrink-0">
                  <div className="flex items-center gap-1.5 text-[10px]">
                    <span className="faint w-6">50%</span>
                    <div className="flex-1 h-1.5 rounded-full bg-slate-100 overflow-hidden"><div className="h-full rounded-full" style={{ width: `${Math.min(100, m.p50 / g.scaleMax * 100)}%`, background: color }} /></div>
                    <span className="mono w-12 text-right">{fmtCompact(m.p50)}</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[10px] mt-1">
                    <span className="faint w-6">90%</span>
                    <div className="flex-1 h-1.5 rounded-full bg-slate-100 overflow-hidden"><div className="h-full rounded-full opacity-60" style={{ width: `${Math.min(100, m.p90 / g.scaleMax * 100)}%`, background: color }} /></div>
                    <span className="mono w-12 text-right">{fmtCompact(m.p90)}</span>
                  </div>
                </div>
                <div className="flex-1 min-w-0 relative">
                  <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none"
                    onMouseMove={e => {
                      const rect = e.currentTarget.getBoundingClientRect()
                      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
                      setHover({ model: m.name, x: ratio * rect.width, tok: ratio * g.scaleMax })
                    }}
                    onMouseLeave={() => setHover(null)}
                    style={{ cursor: 'crosshair' }}>
                    <line x1="0" y1={H} x2={W} y2={H} stroke="#e2e8f0" strokeWidth="1" />
                    <line x1={(globalP50 / g.scaleMax) * W} y1="0" x2={(globalP50 / g.scaleMax) * W} y2={H} stroke="#94a3b8" strokeWidth="1" strokeDasharray="3 3" />
                    <path d={g.d} fill={color} fillOpacity="0.3" stroke={color} strokeWidth="1.2" />
                    <line x1={g.x50} y1={H * 0.2} x2={g.x50} y2={H} stroke={color} strokeWidth="1.5" />
                    <circle cx={g.x90} cy={H * 0.2} r="2.5" fill={color} />
                    {hover?.model === m.name && <line x1={(hover.tok / g.scaleMax) * W} y1="0" x2={(hover.tok / g.scaleMax) * W} y2={H} stroke="#475569" strokeWidth="1" strokeDasharray="2 2" />}
                  </svg>
                  {hover?.model === m.name && (
                    <div className="absolute top-0 z-10 px-1.5 py-0.5 rounded bg-slate-900 text-white text-[10px] mono pointer-events-none whitespace-nowrap"
                      style={{ left: `${Math.min(80, (hover.tok / g.scaleMax) * 100)}%` }}>
                      {fmtCompact(hover.tok)} token
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
      <p className="text-[10px] faint mt-3 flex items-center gap-1"><Info size={11} /> 每模型一条分布曲线（各自归一）；实线=中位数，圆点=90 分位，虚线=全局中位数 {fmtCompact(globalP50)}；鼠标悬停曲线可看对应 token 量</p>
    </div>
  )
}

// ============ 会话明细表 ============
export function SessionTable({ records, costOf }: { records: UsageRecord[]; costOf: (r: UsageRecord) => number }) {
  const [q, setQ] = useState('')
  const [sortBy, setSortBy] = useState<'tokens' | 'cost' | 'recent'>('tokens')
  const [expanded, setExpanded] = useState(false)

  const rows = useMemo(() => {
    const map = new Map<string, { id: string; title?: string; tokens: number; cost: number; req: number; last: number; models: Set<string> }>()
    for (const r of records) {
      const key = r.session || '(未标记会话)'
      const cur = map.get(key) || { id: key, title: r.sessionTitle, tokens: 0, cost: 0, req: 0, last: 0, models: new Set<string>() }
      cur.tokens += r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning
      cur.cost += Math.max(0, costOf(r))
      cur.req++
      cur.last = Math.max(cur.last, r.ts)
      if (!cur.title && r.sessionTitle) cur.title = r.sessionTitle
      cur.models.add(r.model)
      map.set(key, cur)
    }
    return [...map.values()]
      .map(r => ({ ...r, modelCount: r.models.size }))
      .filter(r => (r.title || '').includes(q) || r.id.includes(q))
      .sort((a, b) => sortBy === 'tokens' ? b.tokens - a.tokens : sortBy === 'cost' ? b.cost - a.cost : b.last - a.last)
  }, [records, costOf, q, sortBy])

  const shown = expanded ? rows : rows.slice(0, 8)
  if (!rows.length) return <div className="text-center text-xs faint py-8">暂无会话数据</div>
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-2 text-slate-400" />
          <input className="input !w-48 !pl-7 !py-1.5 !text-xs" placeholder="搜索会话标题/ID…" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <button className="btn btn-sm flex items-center gap-1" onClick={() => setSortBy(sortBy === 'tokens' ? 'cost' : sortBy === 'cost' ? 'recent' : 'tokens')}>
          按{sortBy === 'tokens' ? 'Token' : sortBy === 'cost' ? '费用' : '最近'} <ChevronDown size={12} />
        </button>
        <span className="text-[11px] faint ml-auto">共 {rows.length} 个会话</span>
      </div>
      <table className="dt w-full">
        <thead><tr><th className="text-left">会话</th><th>请求</th><th>模型</th><th>Token</th><th>费用</th></tr></thead>
        <tbody>
          {shown.map(r => (
            <tr key={r.id}>
              <td className="text-left">
                <div className="font-semibold text-xs truncate max-w-[220px]" title={r.title ? `${r.title} · ${r.id}` : r.id}>
                  {r.title || r.id.slice(0, 8)}
                </div>
                <div className="text-[10px] faint mono">{r.id.slice(0, 8)}</div>
              </td>
              <td className="kpi-num">{fmtInt(r.req)}</td>
              <td className="kpi-num">{r.modelCount}</td>
              <td className="kpi-num font-semibold">{fmtCompact(r.tokens)}</td>
              <td className="kpi-num">¥{r.cost.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 8 && (
        <button className="w-full mt-2 py-1.5 rounded-lg text-[11px] font-semibold text-indigo-600 hover:bg-indigo-50 flex items-center justify-center gap-1"
          onClick={() => setExpanded(v => !v)}>
          {expanded ? <>收起 <ChevronUp size={13} /></> : <>展开全部 {rows.length} 个会话 <ChevronDown size={13} /></>}
        </button>
      )}
    </div>
  )
}

// ============ 上下文构成分解 ============
export function ContextBreakdown({ records }: { records: UsageRecord[] }) {
  const data = useMemo(() => {
    const input = records.reduce((s, r) => s + r.input, 0)
    const cacheRead = records.reduce((s, r) => s + r.cacheRead, 0)
    const cacheWrite = records.reduce((s, r) => s + r.cacheWrite, 0)
    const output = records.reduce((s, r) => s + r.output, 0)
    const reasoning = records.reduce((s, r) => s + r.reasoning, 0)
    const total = input + cacheRead + cacheWrite + output + reasoning || 1
    const parts = [
      { name: '缓存命中', v: cacheRead, color: '#0ea5e9' },
      { name: '非缓存输入', v: input, color: '#4f46e5' },
      { name: '缓存写入', v: cacheWrite, color: '#16a34a' },
      { name: '输出', v: output, color: '#e0524d' },
      { name: '推理', v: reasoning, color: '#9333ea' },
    ].filter(p => p.v > 0).map(p => ({ ...p, pct: p.v / total * 100 }))
    const maxReq = Math.max(0, ...records.map(r => r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning))
    return { parts, total, maxReq }
  }, [records])
  if (!data.parts.length) return <div className="text-center text-xs faint py-8">暂无数据</div>
  return (
    <div>
      <div className="flex h-4 rounded-full overflow-hidden mb-3" title="各类 Token 构成">
        {data.parts.map(p => <div key={p.name} style={{ width: `${p.pct}%`, background: p.color }} title={`${p.name} ${p.pct.toFixed(1)}%`} />)}
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
        {data.parts.map(p => (
          <div key={p.name} className="flex items-center gap-2 text-[11px]">
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: p.color }} />
            <span className="text-slate-600 flex-1 truncate">{p.name}</span>
            <span className="text-[10px] faint">{fmtCompact(p.v)}</span>
            <span className="font-semibold kpi-num w-10 text-right">{p.pct.toFixed(1)}%</span>
          </div>
        ))}
      </div>
      <div className="mt-3 pt-2 border-t border-slate-100 text-[10px] faint">
        单次最大请求 {fmtCompact(data.maxReq)} tok · 累计 {fmtCompact(data.total)} tok
      </div>
    </div>
  )
}

// ============ 跨平台合并总览 ============
export function PlatformOverview({ records, costOf, platformFilter, onTogglePlatform, onClearPlatforms }: {
  records: UsageRecord[]
  costOf: (r: UsageRecord) => number
  platformFilter: string[]
  onTogglePlatform: (p: string) => void
  onClearPlatforms: () => void
}) {
  const rows = useMemo(() => {
    const map = new Map<string, { name: string; tokens: number; cost: number; req: number; models: Set<string>; sessions: Set<string> }>()
    for (const r of records) {
      const p = r.platform || '其他'
      const cur = map.get(p) || { name: p, tokens: 0, cost: 0, req: 0, models: new Set<string>(), sessions: new Set<string>() }
      cur.tokens += r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning
      cur.cost += Math.max(0, costOf(r)); cur.req++
      cur.models.add(r.model); if (r.session) cur.sessions.add(r.session)
      map.set(p, cur)
    }
    const totalTok = [...map.values()].reduce((s, r) => s + r.tokens, 0) || 1
    return [...map.values()].map(r => ({ ...r, modelCount: r.models.size, sessionCount: r.sessions.size, share: r.tokens / totalTok }))
      .sort((a, b) => b.tokens - a.tokens)
  }, [records, costOf])
  if (!rows.length) return <div className="text-center text-xs faint py-6">暂无平台数据</div>
  const only = platformFilter.length === 1 && rows.length > 1 ? rows.filter(r => r.name === platformFilter[0]) : rows
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <span className="text-xs muted">多 Agent 数据已合并统计 · 点下方平台可只看该平台</span>
        {rows.some(r => r.name === '豆包工作') && (
          <span className="text-[10px] px-2 py-0.5 rounded bg-amber-50 text-amber-700" title="按官方折算 1 点≈¥0.06，再依对应模型单价反推 token（缓存:输入:输出 7:2:1 结构），为估算值">
            豆包工作用量按消耗点数换算估算，仅供参考
          </span>
        )}
        {platformFilter.length > 0 && (
          <button className="btn btn-sm text-indigo-600" onClick={onClearPlatforms}>合并全部平台</button>
        )}
      </div>
      <div className="flex h-4 rounded-full overflow-hidden mb-3">
        {rows.map(r => <div key={r.name} style={{ width: `${r.share * 100}%`, background: stableColor('plat:' + r.name) }} title={`${r.name} ${(r.share * 100).toFixed(1)}%`} />)}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
        {rows.map(r => {
          const active = platformFilter.length === 0 || platformFilter.includes(r.name)
          return (
            <button key={r.name} onClick={() => onTogglePlatform(r.name)}
              className={'text-left p-3 rounded-xl border transition ' + (active ? 'border-indigo-200 bg-indigo-50/50' : 'border-slate-200 bg-white opacity-60 hover:opacity-100')}>
              <div className="flex items-center gap-2 mb-1">
                <span className="w-2.5 h-2.5 rounded-full" style={{ background: stableColor('plat:' + r.name) }} />
                <span className="font-bold text-sm flex-1 truncate">{r.name}</span>
                <span className="text-xs font-semibold kpi-num">{(r.share * 100).toFixed(1)}%</span>
              </div>
              <div className="flex items-baseline gap-3 mt-1">
                <span className="font-bold text-lg kpi-num whitespace-nowrap">{fmtCompact(r.tokens)}</span>
                <span className="text-xs muted whitespace-nowrap">¥{r.cost.toFixed(2)}</span>
              </div>
              <div className="text-[10px] faint mt-1">{fmtInt(r.req)} 次请求 · {r.modelCount} 个模型 · {r.sessionCount} 个会话</div>
            </button>
          )
        })}
      </div>
      {platformFilter.length > 0 && (
        <p className="text-[10px] faint mt-2">当前筛选平台合计：{fmtCompact(only.reduce((s, r) => s + r.tokens, 0))} tok · ¥{only.reduce((s, r) => s + r.cost, 0).toFixed(2)}</p>
      )}
    </div>
  )
}

// ============ 模型成本对比 ============
export function ModelCostCompare({ records, prices, rate, currentCost }: {
  records: UsageRecord[]
  prices: Record<string, import('../types').Price>
  rate: number
  currentCost: number
}) {
  const rows = useMemo(() => {
    const sum = (k: 'input' | 'output' | 'cacheRead' | 'cacheWrite') => records.reduce((s, r) => s + (r[k] || 0), 0)
    const base = { input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite') }
    // 挑各厂商代表模型（价格表里有的优先）
    const preferred = ['gpt-6.2-astra', 'gpt-6.2-sol', 'claude-opus-5.5', 'claude-sonnet-5.5', 'gemini-4-neon', 'gemini-4-hydrogen', 'deepseek-v4.1-flash', 'glm-5.4', 'kimi-k3', 'qwen4-max', 'minimax-m4', 'hy4-flash']
    const toC = (v: number, c: 'USD' | 'CNY') => c === 'USD' ? v * rate : v
    const list = preferred.filter(k => prices[k]).map(k => {
      const p = prices[k]
      const i = toC(p.input, p.currency), o = toC(p.output, p.currency), cr = toC(p.cacheRead, p.currency)
      const cost = (base.input / 1e6) * i + (base.output / 1e6) * o + (base.cacheRead / 1e6) * cr + (base.cacheWrite / 1e6) * i
      return { key: k, i, o, cost }
    }).sort((a, b) => a.cost - b.cost)
    return { list, base }
  }, [records, prices, rate])
  if (!records.length || !rows.list.length) return null
  return (
    <div className="overflow-x-auto">
      <p className="text-[11px] muted mb-2">
        同样这批用量（输入 {fmtCompact(rows.base.input)}、输出 {fmtCompact(rows.base.output)}、缓存 {fmtCompact(rows.base.cacheRead)}），当前实际花 <b>¥{currentCost.toFixed(2)}</b>。换用下面模型大约要花：
      </p>
      <table className="dt w-full">
        <thead><tr><th className="text-left">换成模型</th><th>输入 ¥/M</th><th>输出 ¥/M</th><th>估算费用</th><th>与当前对比</th></tr></thead>
        <tbody>
          {rows.list.map(c => {
            const diff = c.cost - currentCost
            return (
              <tr key={c.key}>
                <td className="text-left font-semibold">{c.key}</td>
                <td className="mono">{c.i.toFixed(2)}</td>
                <td className="mono">{c.o.toFixed(2)}</td>
                <td className="font-bold mono">¥{c.cost.toFixed(2)}</td>
                <td className={'mono font-semibold ' + (diff < 0 ? 'text-emerald-600' : diff > 0 ? 'text-red-500' : 'text-slate-500')}>
                  {diff === 0 ? '—' : (diff < 0 ? '省 ¥' : '+¥') + Math.abs(diff).toFixed(2)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

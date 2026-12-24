import { useMemo, useState } from 'react'
import {
  Coins, Zap, Layers3, Percent, Info, FolderOpen, CalendarRange, Download, FileSpreadsheet, Image as ImageIcon, Database, ChevronDown, Check, Sparkles, BarChart3, ChevronUp,
} from 'lucide-react'
import { exportAggsCSV, exportRecordsCSV, exportReportPNG } from '../lib/export'
import type { UsageRecord, ModelAgg } from '../types'
import type { ImportBatch } from '../lib/storage'
import { fmtInt, fmtCompact, fmtMoney, fmtDateTime } from '../lib/format'
import { matchPrice, calcCost, toCNY, blendedUnitPriceCNY, actualModelForFree, calcActualCostOfFree } from '../lib/pricing'
import { DailyCostChart, VendorPieChart, DailyTokenStack, TokenComposition, CostTreemap, ToolRanking, CommandRanking, TimeDistribution, AnnualHeatmap, ModelCostRanking } from './Charts'
import { WorkspaceDistribution, DailyHeatmap, RequestSizeDistribution, SessionTable, ContextBreakdown, PlatformOverview, ModelCostCompare } from './AnalysisPanels'

interface Props {
  records: UsageRecord[]
  aggs: ModelAgg[]
  batches: ImportBatch[]
  selectedIds: string[]
  prices: Record<string, import('../types').Price>
  rate: number
  onSelectBatches: (ids: string[]) => void
  onGoSource: () => void
}

type Range = 'all' | '1' | '3' | '7' | '30' | 'custom'

function Kpi({ icon, label, value, sub, accent }: any) {
  return (
    <div className="card card-pad flex items-start gap-3">
      <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0" style={{ background: accent + '18', color: accent }}>
        {icon}
      </div>
      <div className="min-w-0">
        <div className="text-xs muted mb-1">{label}</div>
        <div className="kpi-num text-[22px] font-bold leading-tight">{value}</div>
        {sub && <div className="text-[11px] faint mt-0.5">{sub}</div>}
      </div>
    </div>
  )
}

export default function Dashboard({ records, batches, selectedIds, prices, rate, onSelectBatches, onGoSource }: Props) {
  const [range, setRange] = useState<Range>('all')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [sourceOpen, setSourceOpen] = useState(false)

  const sourceLabel = selectedIds.length === 0 ? '全部数据'
    : selectedIds.length === 1 ? (batches.find(b => b.id === selectedIds[0])?.name || '历史数据')
    : `${selectedIds.length} 个批次`

  function toggleBatch(id: string) {
    const next = selectedIds.includes(id) ? selectedIds.filter(x => x !== id) : [...selectedIds, id]
    onSelectBatches(next)
  }

  // 以数据中最新时间为锚（导入的多是历史日志，用电脑当前时间会筛空）
  const anchor = useMemo(() => {
    const ts = records.map(r => r.ts).filter(t => t > 0)
    return ts.length ? Math.max(...ts) : 0
  }, [records])

  // 平台筛选（跨平台合并：默认全部平台合并看）
  const [platformFilter, setPlatformFilter] = useState<string[]>([])
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [usePeak, setUsePeak] = useState(false) // 峰谷计价开关（默认关，保证精确费用可核对）
  function togglePlatform(p: string) {
    setPlatformFilter(prev => {
      const next = prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p]
      return next.length === 0 ? [] : next
    })
  }

  // 时间筛选后的记录（未按平台筛）
  const timeFiltered = useMemo(() => {
    if (range === 'all' || !anchor) return records
    if (range === 'custom') {
      const from = customFrom ? new Date(customFrom + 'T00:00:00').getTime() : 0
      const to = customTo ? new Date(customTo + 'T23:59:59').getTime() : Infinity
      return records.filter(r => r.ts >= from && r.ts <= to)
    }
    const days = Number(range)
    const cutoff = anchor - days * 86400_000
    return records.filter(r => r.ts >= cutoff)
  }, [records, range, anchor, customFrom, customTo])

  // 再按平台筛选（跨平台合并可任意组合平台）
  const filtered = useMemo(() => {
    if (!platformFilter.length) return timeFiltered
    return timeFiltered.filter(r => platformFilter.includes(r.platform || '其他'))
  }, [timeFiltered, platformFilter])

  // 逐条精确计费
  const costOfAll = useMemo(() => (r: UsageRecord) => {
    const { price } = matchPrice(r.model, prices)
    return toCNY(calcCost(r, price, usePeak), rate)
  }, [prices, rate, usePeak])
  const scoped = useMemo(() => {
    const totalCost = filtered.reduce((s, r) => s + costOfAll(r), 0)
    return { costOf: costOfAll, totalCost }
  }, [costOfAll, filtered])

  const stats = useMemo(() => {
    const totalTokens = filtered.reduce((s, r) => s + r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning, 0)
    const cacheHit = filtered.reduce((s, r) => s + r.cacheRead, 0)
    const cacheTotal = cacheHit + filtered.reduce((s, r) => s + r.input, 0)
    const hitRate = cacheTotal > 0 ? cacheHit / cacheTotal : 0
    return { totalTokens, totalCost: scoped.totalCost, hitRate, cacheHit }
  }, [filtered, scoped])

  // 复盘向洞察：缓存节省、价格覆盖率、成本异常
  const insight = useMemo(() => {
    let cacheSaved = 0, matchedTok = 0
    for (const r of filtered) {
      const { price, matched } = matchPrice(r.model, prices)
      const pIn = price.currency === 'USD' ? price.input * rate : price.input
      const pCr = price.currency === 'USD' ? price.cacheRead * rate : price.cacheRead
      cacheSaved += Math.max(0, (r.cacheRead / 1e6) * (pIn - pCr))
      const tok = r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning
      if (matched) matchedTok += tok
    }
    const totalTokAll = filtered.reduce((s, r) => s + r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning, 0) || 1
    const byDay = new Map<string, number>()
    for (const r of filtered) {
      const d = r.ts ? new Date(r.ts).toLocaleDateString('zh-CN') : ''
      byDay.set(d, (byDay.get(d) || 0) + costOfAll(r))
    }
    const vals = [...byDay.values()]
    let alert: string | undefined
    if (vals.length >= 2) {
      const avg = vals.reduce((s, v) => s + v, 0) / vals.length
      let best: [string, number] | null = null
      for (const [d, v] of byDay) if (!best || v > best[1]) best = [d, v]
      if (best && avg > 0 && best[1] > avg * 2 && best[1] >= 1) {
        alert = best[0] + ' 费用约 ¥' + best[1].toFixed(2) + '，约为日均（¥' + avg.toFixed(2) + '）的 ' + (best[1] / avg).toFixed(1) + ' 倍，建议重点查看当天会话。'
      }
    }
    return { cacheSaved, coverage: matchedTok / totalTokAll, alert }
  }, [filtered, prices, rate, costOfAll])

  // 每模型的分项费用构成（用于核对精确费用）
  const costParts = useMemo(() => {
    const m = new Map<string, { inC: number; outC: number; crC: number; cwC: number; inP: number; crP: number; outP: number }>()
    for (const r of filtered) {
      const { price } = matchPrice(r.model, prices)
      const c = calcCost(r, price, usePeak)
      const cur = m.get(r.model) || { inC: 0, outC: 0, crC: 0, cwC: 0, inP: 0, crP: 0, outP: 0 }
      cur.inC += toCNY({ ...c, total: c.inputCost }, rate)
      cur.outC += toCNY({ ...c, total: c.outputCost }, rate)
      cur.crC += toCNY({ ...c, total: c.cacheReadCost }, rate)
      cur.cwC += toCNY({ ...c, total: c.cacheWriteCost }, rate)
      const f = (v: number) => (price.currency === 'USD' ? v * rate : v)
      cur.inP = f(price.input); cur.crP = f(price.cacheRead); cur.outP = f(price.output)
      m.set(r.model, cur)
    }
    return m
  }, [filtered, prices, rate, usePeak])

  // 免费档模型的「实际调用费用」：按对应付费模型单价计算（仅展示，不计入总费用）
  const actualCostByModel = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of filtered) {
      const c = calcActualCostOfFree(r, prices, rate, usePeak)
      if (c > 0) m.set(r.model, (m.get(r.model) || 0) + c)
    }
    return m
  }, [filtered, prices, rate, usePeak])

  const vendorCost = useMemo(() => {
    const map = new Map<string, number>()
    for (const r of filtered) map.set(r.vendor, (map.get(r.vendor) || 0) + scoped.costOf(r))
    return [...map.entries()].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value)
  }, [filtered, scoped])

  const vendorTokens = useMemo(() => {
    const map = new Map<string, number>()
    for (const r of filtered) map.set(r.vendor, (map.get(r.vendor) || 0) + (r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning))
    return [...map.entries()].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value)
  }, [filtered])

  // 筛选后按模型的明细
  const scopedAggs = useMemo(() => {
    const map = new Map<string, ModelAgg>()
    for (const r of filtered) {
      if (!map.has(r.model)) map.set(r.model, {
        model: r.model, vendor: r.vendor, records: 0, input: 0, output: 0,
        cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0,
        costCNY: 0, currency: 'CNY', rawCost: 0,
      })
      const a = map.get(r.model)!
      a.records++; a.input += r.input; a.output += r.output; a.cacheRead += r.cacheRead
      a.cacheWrite += r.cacheWrite; a.reasoning += r.reasoning
      a.totalTokens += r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning
      a.costCNY += scoped.costOf(r)
    }
    return [...map.values()].sort((a, b) => b.costCNY - a.costCNY)
  }, [filtered, scoped])

  if (records.length === 0) {
    return (
      <div className="card card-pad flex flex-col items-center justify-center py-24 text-center">
        <div className="w-14 h-14 rounded-2xl mx-auto mb-4 flex items-center justify-center" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
          <Layers3 size={26} />
        </div>
        <h2 className="text-lg font-bold mb-1">还没有数据</h2>
        <p className="muted mb-5 max-w-md">在「数据接入」选择日志文件、整个目录或账单，即可自动识别并查看用量与成本。</p>
        <button className="btn btn-primary" onClick={onGoSource}>去接入数据</button>
      </div>
    )
  }

  const ranges: Array<{ id: Range; label: string }> = [
    { id: 'all', label: '全部' }, { id: '1', label: '近1天' }, { id: '3', label: '近3天' },
    { id: '7', label: '近7天' }, { id: '30', label: '近30天' }, { id: 'custom', label: '自定义' },
  ]

  return (
    <div className="flex flex-col gap-4">
      {/* 工具栏：分两行，避免手机端拥挤 */}
      <div className="card card-pad flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn btn-sm flex items-center gap-1" onClick={onGoSource} title="返回数据接入">
            <FolderOpen size={13} /> 接入/重扫
          </button>
          <div className="relative">
            <button className="btn btn-sm flex items-center gap-1.5" onClick={() => setSourceOpen(v => !v)}>
              <Database size={13} className="text-indigo-600" />
              <span className="max-w-[130px] truncate">{sourceLabel}</span>
              <ChevronDown size={12} />
            </button>
            {sourceOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setSourceOpen(false)} />
                <div className="absolute top-full left-0 mt-1 z-20 w-[280px] bg-white border border-slate-200 rounded-xl shadow-xl p-2 max-h-[340px] overflow-auto">
                  <div className="text-[10px] faint px-2 py-1">选择要看的数据（可多选组合）</div>
                  <button className={'w-full flex items-center gap-2 px-2 py-2 rounded-lg text-xs text-left hover:bg-slate-50 ' + (selectedIds.length === 0 ? 'bg-indigo-50 text-indigo-700 font-semibold' : '')}
                    onClick={() => { onSelectBatches([]); setSourceOpen(false) }}>
                    <span className={'w-4 h-4 rounded border flex items-center justify-center ' + (selectedIds.length === 0 ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-slate-300')}>
                      {selectedIds.length === 0 && <Check size={11} />}
                    </span>
                    全部批次合并
                    <span className="ml-auto faint">{fmtInt(records.length)} 条</span>
                  </button>
                  <div className="h-px bg-slate-100 my-1" />
                  {batches.map(b => {
                    const on = selectedIds.includes(b.id)
                    return (
                      <button key={b.id} className="w-full flex items-center gap-2 px-2 py-2 rounded-lg text-xs text-left hover:bg-slate-50"
                        onClick={() => toggleBatch(b.id)}>
                        <span className={'w-4 h-4 rounded border flex items-center justify-center shrink-0 ' + (on ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-slate-300')}>
                          {on && <Check size={11} />}
                        </span>
                        <span className="flex-1 min-w-0">
                          <span className="block truncate font-medium">{b.name}</span>
                          <span className="block text-[10px] faint">{new Date(b.createdAt).toLocaleString('zh-CN')} · {fmtInt(b.count)} 条</span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </>
            )}
          </div>
          <span className="w-px h-5 bg-slate-200 mx-0.5 hidden sm:inline" />
          <CalendarRange size={14} className="text-slate-400 shrink-0" />
          <div className="flex items-center gap-1 overflow-x-auto max-w-full pb-0.5">
            {ranges.map(r => (
              <button key={r.id} onClick={() => setRange(r.id)}
                className={'px-2.5 py-1.5 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 ' +
                  (range === r.id ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100')}>
                {r.label}
              </button>
            ))}
          </div>
          {range === 'custom' && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <input type="date" className="input !w-32 !py-1 !text-xs" value={customFrom} onChange={e => setCustomFrom(e.target.value)} />
              <span className="text-xs faint">至</span>
              <input type="date" className="input !w-32 !py-1 !text-xs" value={customTo} onChange={e => setCustomTo(e.target.value)} />
            </div>
          )}
          <span className="ml-auto text-[11px] faint hidden lg:inline whitespace-nowrap">
            截至 {anchor ? fmtDateTime(anchor) : '—'} · {fmtInt(filtered.length)}/{fmtInt(timeFiltered.length)} 条
          </span>
          <div className="flex items-center gap-1 ml-auto lg:ml-0">
            <Download size={13} className="text-slate-400" />
            <button className="btn btn-sm !px-2" title="导出报告图片"
              onClick={() => exportReportPNG({
                totalCost: stats.totalCost, totalTokens: stats.totalTokens,
                requests: filtered.length, models: scopedAggs.length, hitRate: stats.hitRate,
                aggs: scopedAggs,
              })}><ImageIcon size={13} /> 报告</button>
            <button className="btn btn-sm !px-2" title="导出逐模型明细 CSV"
              onClick={() => exportAggsCSV(scopedAggs)}><FileSpreadsheet size={13} /> 模型</button>
            <button className="btn btn-sm !px-2" title="导出逐条用量 CSV"
              onClick={() => exportRecordsCSV(filtered)}><FileSpreadsheet size={13} /> 明细</button>
          </div>
        </div>
      </div>

      {/* ============ 第一屏：KPI 概览 ============ */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Kpi icon={<Zap size={18} />} accent="#e0524d" label="总消耗" value={fmtCompact(stats.totalTokens)} sub={`${fmtInt(stats.totalTokens)} 枚`} />
        <Kpi icon={<Coins size={18} />} accent="#4f46e5" label="预估费用" value={fmtMoney(stats.totalCost)} sub="分项单价精确计算" />
        <Kpi icon={<Percent size={18} />} accent="#16a34a" label="缓存命中率" value={`${(stats.hitRate * 100).toFixed(1)}%`} sub={`命中 ${fmtCompact(stats.cacheHit)}`} />
        <Kpi icon={<Layers3 size={18} />} accent="#0ea5e9" label="请求 / 模型" value={`${fmtInt(filtered.length)} / ${scopedAggs.length}`} sub="条记录 / 个模型" />
        <Kpi icon={<Sparkles size={18} />} accent="#14b8a6" label="缓存已省" value={fmtMoney(insight.cacheSaved)} sub="较全价输入节省" />
        <Kpi icon={<Percent size={18} />} accent="#8b5cf6" label="价格覆盖率" value={`${(insight.coverage * 100).toFixed(1)}%`} sub="明确单价用量占比" />
      </div>

      {/* 成本异常提醒 */}
      {insight.alert && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 flex items-center gap-2">
          <Info size={14} className="text-amber-600 shrink-0" />
          <span><b>消耗异常提醒：</b>{insight.alert}</span>
        </div>
      )}

      {/* ============ 跨平台合并（核心） ============ */}
      <div className="card card-pad">
        <div className="flex items-center justify-between mb-2">
          <h3 className="font-bold text-sm">跨平台合并视图</h3>
          <span className="tag">多 Agent 一起看</span>
        </div>
        <PlatformOverview records={timeFiltered} costOf={costOfAll} platformFilter={platformFilter}
          onTogglePlatform={togglePlatform} onClearPlatforms={() => setPlatformFilter([])} />
      </div>

      {/* ============ 第二屏：趋势与排行 ============ */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="card card-pad lg:col-span-2">
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-bold text-sm">每日消耗趋势</h3>
            <span className="tag">按天 · 人民币</span>
          </div>
          <DailyCostChart records={filtered} costOf={scoped.costOf} />
        </div>
        <div className="card card-pad">
          <h3 className="font-bold text-sm mb-3">模型费用排行</h3>
          <ModelCostRanking records={filtered} costOf={scoped.costOf} />
        </div>
      </div>

      {/* ============ 第三屏：明细与会话 ============ */}
      <div className="card card-pad overflow-x-auto">
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-bold text-sm">模型明细</h3>
          <div className="flex items-center gap-2">
            <button className={'btn btn-sm !py-0.5 !text-[11px] ' + (usePeak ? 'btn-primary' : '')} onClick={() => setUsePeak(v => !v)}
              title="开启后 DeepSeek 等模型在工作日 9-12/14-18 点高峰时段按 2 倍单价计费；默认关闭，按标准单价计算">
              {usePeak ? '峰谷计价：已开启' : '峰谷计价：关闭'}
            </button>
            <span className="tag flex gap-1"><Info size={11} /> 悬停费用可看分项算式</span>
          </div>
        </div>
        <table className="dt">
          <thead>
            <tr>
              <th>模型</th><th>请求</th><th>输入</th><th>输出</th><th>缓存用量</th>
              <th>总 Token</th><th title="分项单价 × 各项 token 之和；鼠标悬停查看算式">精确费用 ¥</th>
              <th className="cursor-help" title="缓存:输入:输出 = 7:2:1 折算的综合单价（元/百万token）">一般用量 ¥/M</th>
              <th className="cursor-help" title="按一般用量综合单价 × 总 Token 估算">按一般用量 ¥</th>
              <th className="cursor-help" title="免费档模型按对应付费模型单价计算的实际调用费用（仅展示，不计入实际费用）">实际调用 ¥</th>
            </tr>
          </thead>
          <tbody>
            {scopedAggs.map(a => {
              const { price } = matchPrice(a.model, prices)
              const blended = blendedUnitPriceCNY(price, rate)
              const blendedCost = blended * a.totalTokens / 1e6
              return (
              <tr key={a.model}>
                <td>
                  <div className="font-semibold flex items-center gap-1.5 flex-wrap">
                    {a.model}
                    {actualModelForFree(a.model) && (
                      <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700"
                        title={`免费档 · 按 ${actualModelForFree(a.model)} 单价计算实际调用费用`}>
                        免费档 → {actualModelForFree(a.model)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] faint">{a.vendor}</div>
                </td>
                <td>{fmtInt(a.records)}</td>
                <td>{fmtCompact(a.input)}</td>
                <td>{fmtCompact(a.output)}</td>
                <td title="含缓存命中读取与缓存写入" className="whitespace-nowrap">{fmtCompact(a.cacheRead + a.cacheWrite)}</td>
                <td className="font-semibold whitespace-nowrap">{fmtCompact(a.totalTokens)}</td>
                <td className="font-bold whitespace-nowrap" title={(() => { const c = costParts.get(a.model); if (!c) return ""; const lines = [`输入 ${fmtMoney(c.inP)}/M × ${(a.input / 1e6).toFixed(2)}M = ¥${c.inC.toFixed(2)}`, `输出 ${fmtMoney(c.outP)}/M × ${(a.output / 1e6).toFixed(2)}M = ¥${c.outC.toFixed(2)}`, `缓存命中 ${fmtMoney(c.crP)}/M × ${(a.cacheRead / 1e6).toFixed(2)}M = ¥${c.crC.toFixed(2)}`]; if (a.cacheWrite > 0) lines.push(`缓存写入额外 ¥${c.cwC.toFixed(2)}`); return lines.join("\n") + `\n合计 = ¥${a.costCNY.toFixed(2)}`; })()}>{fmtMoney(a.costCNY)}</td>
                <td className="mono text-indigo-600 whitespace-nowrap">{fmtMoney(blended)}</td>
                <td className="mono whitespace-nowrap">{fmtMoney(blendedCost)}</td>
                <td className="mono whitespace-nowrap" title={actualModelForFree(a.model)
                  ? `${a.model} 为免费档，此处按 ${actualModelForFree(a.model)} 的单价算出实际调用费用（你的实际支出仍为 ¥0）`
                  : '非免费档，实际调用费用即精确费用'}>
                  {actualModelForFree(a.model)
                    ? <span className="font-semibold text-emerald-700" title={`对应 ${actualModelForFree(a.model)}`}>{fmtMoney(actualCostByModel.get(a.model) || 0)}</span>
                    : <span className="faint">—</span>}
                </td>
              </tr>
            )})}
          </tbody>
        </table>
        <p className="text-[10px] faint mt-2">「精确费用」= 输入×输入单价 + 输出×输出单价 + 缓存×缓存单价（悬停可看算式）。「按一般用量」为榜单 7:2:1 综合口径参考值。「实际调用 ¥」仅免费档显示：按对应付费模型单价估算的调用价值，<b>不计入你的实际支出</b>。</p>
      </div>

      <div className="card card-pad">
        <h3 className="font-bold text-sm mb-2">会话消耗排行</h3>
        <SessionTable records={filtered} costOf={scoped.costOf} />
      </div>

      {/* 模型成本对比 + 厂商占比 */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="card card-pad lg:col-span-2">
          <h3 className="font-bold text-sm mb-2">模型成本对比</h3>
          <ModelCostCompare records={filtered} prices={prices} rate={rate} currentCost={stats.totalCost} />
        </div>
        <div className="card card-pad">
          <h3 className="font-bold text-sm mb-2">厂商费用 / Token 占比</h3>
          <VendorPieChart data={vendorCost} tokenData={vendorTokens} />
        </div>
      </div>

      {/* ============ 高级分析（可折叠） ============ */}
      <div className="card card-pad !py-3 flex items-center justify-between cursor-pointer" onClick={() => setAdvancedOpen(v => !v)}>
        <span className="font-bold text-sm flex items-center gap-2"><BarChart3 size={15} className="text-indigo-600" /> 高级分析（热力图、工作空间、工具、构成等 {advancedOpen ? '收起' : '展开'}）</span>
        {advancedOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </div>

      {advancedOpen && (
        <>
          <div className="card card-pad">
            <h3 className="font-bold text-sm mb-2">活跃热力图</h3>
            <AnnualHeatmap records={filtered} />
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <WorkspaceDistribution records={filtered} />
            <DailyHeatmap records={filtered} />
          </div>
          <RequestSizeDistribution records={filtered} />
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="card card-pad">
              <h3 className="font-bold text-sm mb-3">Token 构成</h3>
              <TokenComposition records={filtered} />
            </div>
            <div className="card card-pad">
              <h3 className="font-bold text-sm mb-2">费用构成</h3>
              <CostTreemap records={filtered} costOf={scoped.costOf} />
            </div>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="card card-pad">
              <h3 className="font-bold text-sm mb-2">工具 / 命令调用</h3>
              <ToolRanking records={filtered} costOf={scoped.costOf} />
            </div>
            <div className="card card-pad">
              <h3 className="font-bold text-sm mb-2">命令执行排行</h3>
              <CommandRanking records={filtered} />
            </div>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="card card-pad">
              <h3 className="font-bold text-sm mb-2">耗时分布</h3>
              <TimeDistribution records={filtered} />
            </div>
            <div className="card card-pad">
              <h3 className="font-bold text-sm mb-2">上下文构成</h3>
              <ContextBreakdown records={filtered} />
            </div>
          </div>
          <div className="card card-pad">
            <h3 className="font-bold text-sm mb-2">每日 Token 用量（按厂商堆叠）</h3>
            <DailyTokenStack records={filtered} />
          </div>
        </>
      )}
    </div>
  )
}

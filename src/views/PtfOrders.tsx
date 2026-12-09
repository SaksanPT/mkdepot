import { Fragment, useEffect, useMemo, useState } from 'react'
import * as XLSX from 'xlsx'
import { supabase } from '../lib/supabase'

/* ────────────────────────────────────────────────────────────────────
   ใบสั่ง PTF — หน้าคลัง (แยกจากใบสั่งสถานี PTC OLP)
   รอเปิด PO: แก้จำนวนลัง → Export → ใส่เลข PO แล้วยืนยัน
   รอจัดส่ง: ติ๊กจัดส่งแล้ว (เกิน 7 วันนับจากเปิด PO ขึ้นจัดส่งเสร็จเอง)
   ใบ PTF เป็นของออกจากคลังไปลูกค้า ไม่นับในการคำนวณเติมสถานี
                                                                      */

interface Order {
  id: number; cust_code: string; cust_name: string
  status: string; status_eff: string; note: string | null
  created_at: string; po_no: string | null; po_at: string | null
  delivered_eff: string | null; cancelled_at: string | null; cancel_reason: string | null
  exported_at: string | null; export_count: number
}
interface Line {
  id: number; order_id: number; mat_code: string; cases_req: number; cases: number
  case_pcs: number; depot_cases: number | null
  items: { template_descr: string | null; desc_th: string | null; uom: string | null } | null
}
interface Cust { cust_code: string; cust_name: string; is_active: boolean }

type Tab = 'รอเปิดPO' | 'รอจัดส่ง' | 'จัดส่งแล้ว' | 'ยกเลิก'
const TABS: [Tab, string][] = [
  ['รอเปิดPO', 'รอเปิด PO'], ['รอจัดส่ง', 'รอจัดส่ง'], ['จัดส่งแล้ว', 'จัดส่งแล้ว'], ['ยกเลิก', 'ยกเลิก'],
]

const n0 = (v: number | null | undefined) => (v ?? 0).toLocaleString('th-TH', { maximumFractionDigits: 0 })
const name = (l: Line) => l.items?.template_descr ?? l.items?.desc_th ?? l.mat_code
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString('th-TH', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
}) : '—'
const daysSince = (iso: string | null) => iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : 0
const todayISO = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export default function PtfOrders() {
  const [tab, setTab] = useState<Tab>('รอเปิดPO')
  const [orders, setOrders] = useState<Order[]>([])
  const [lines, setLines] = useState<Line[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [open, setOpen] = useState<Set<number>>(new Set())
  const [po, setPo] = useState<Record<number, string>>({})
  const [edit, setEdit] = useState<Record<number, string>>({})
  const [shipDate, setShipDate] = useState(todayISO())
  const [askCancel, setAskCancel] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const [copied, setCopied] = useState(false)
  const [depot, setDepot] = useState<{ date: string | null; qty: Map<string, number> }>({ date: null, qty: new Map() })

  const link = `${window.location.origin}${window.location.pathname}#order-ptf`

  useEffect(() => { void load() }, [tab])

  async function load() {
    setErr(''); setPicked(new Set()); setAskCancel(false)
    const since = new Date(Date.now() - 60 * 86400000).toISOString()
    const done = tab === 'จัดส่งแล้ว' || tab === 'ยกเลิก'
    let qy = supabase.from('v_ptf_orders').select('*').eq('status_eff', tab)
      .order('created_at', { ascending: !done })
    if (done) qy = qy.gte('created_at', since)
    const [o, c] = await Promise.all([
      qy.limit(500),
      supabase.from('v_ptf_orders').select('status_eff').in('status_eff', ['รอเปิดPO', 'รอจัดส่ง']),
    ])
    if (o.error) { setErr(o.error.message); return }
    const list = (o.data ?? []) as Order[]
    setOrders(list)
    const cc: Record<string, number> = {}
    ;((c.data ?? []) as { status_eff: string }[]).forEach((r) => { cc[r.status_eff] = (cc[r.status_eff] ?? 0) + 1 })
    setCounts(cc)
    if (list.length === 0) { setLines([]); return }
    const l = await supabase.from('ptf_order_lines')
      .select('id, order_id, mat_code, cases_req, cases, case_pcs, depot_cases, items(template_descr, desc_th, uom)')
      .in('order_id', list.map((x) => x.id)).order('id')
    if (l.error) { setErr(l.error.message); return }
    const ls = (l.data ?? []) as unknown as Line[]
    setLines(ls)
    // ของในคลังจากไฟล์ WMS ล่าสุด (ชิ้น) ไว้ดูตอนแก้จำนวน
    const last = await supabase.from('depot_stock').select('snapshot_date')
      .order('snapshot_date', { ascending: false }).limit(1)
    const dd = (last.data?.[0] as { snapshot_date: string } | undefined)?.snapshot_date ?? null
    if (dd) {
      const ds = await supabase.from('depot_stock').select('mat_code, qty_pcs')
        .eq('snapshot_date', dd).in('mat_code', [...new Set(ls.map((x) => x.mat_code))])
      setDepot({ date: dd, qty: new Map(((ds.data ?? []) as { mat_code: string; qty_pcs: number }[]).map((r) => [r.mat_code, r.qty_pcs])) })
    } else setDepot({ date: null, qty: new Map() })
    if (tab === 'รอเปิดPO') setOpen(new Set(list.map((x) => x.id)))
  }

  const byOrder = useMemo(() => {
    const m = new Map<number, Line[]>()
    lines.forEach((l) => m.set(l.order_id, [...(m.get(l.order_id) ?? []), l]))
    return m
  }, [lines])

  function toggle<T>(set: Set<T>, k: T, fn: (s: Set<T>) => void) {
    const n = new Set(set); if (n.has(k)) n.delete(k); else n.add(k); fn(n)
  }

  async function saveQty(l: Line) {
    const raw = edit[l.id]
    if (raw === undefined) return
    const q = Math.max(0, Math.floor(Number(raw) || 0))
    if (q === l.cases) { setEdit((e) => { const n = { ...e }; delete n[l.id]; return n }); return }
    const { error } = await supabase.rpc('ptf_update_qty', { p_line_id: l.id, p_cases: q })
    if (error) { setErr(error.message); return }
    setLines((ls) => ls.map((x) => x.id === l.id ? { ...x, cases: q } : x))
    setEdit((e) => { const n = { ...e }; delete n[l.id]; return n })
  }

  async function openPo() {
    const items = [...picked].map((id) => ({ id, po_no: (po[id] ?? '').trim() }))
    if (!items.length) return
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('ptf_open_po', { p_items: items })
    setBusy(false)
    if (error) { setErr(error.message); return }
    const noPo = items.filter((i) => !i.po_no).length
    setMsg(`เปิด PO แล้ว ${(data as number) ?? 0} ใบ — ลูกค้าเห็นสถานะ "เปิด PO แล้ว รอจัดส่ง"` +
      (noPo ? ` · ${noPo} ใบไม่ได้ใส่เลข PO` : ''))
    await load()
  }

  async function deliver() {
    if (!picked.size) return
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('ptf_deliver', { p_ids: [...picked] })
    setBusy(false)
    if (error) { setErr(error.message); return }
    setMsg(`บันทึกจัดส่งแล้ว ${(data as number) ?? 0} ใบ`)
    await load()
  }

  async function cancel() {
    if (!picked.size) return
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('ptf_cancel', { p_ids: [...picked], p_reason: reason })
    setBusy(false); setAskCancel(false); setReason('')
    if (error) { setErr(error.message); return }
    setMsg(`ยกเลิกแล้ว ${(data as number) ?? 0} ใบ — ลูกค้าเห็นสถานะยกเลิกพร้อมเหตุผล`)
    await load()
  }

  /** ออกไฟล์ Excel — แถวละ 1 สินค้า เรียงตามชื่อลูกค้า */
  async function exportXlsx() {
    const ids = picked.size ? [...picked] : orders.map((o) => o.id)
    const sel = orders.filter((o) => ids.includes(o.id))
    const rows = sel
      .slice().sort((a, b) => a.cust_name.localeCompare(b.cust_name, 'th') || a.id - b.id)
      .flatMap((o) => (byOrder.get(o.id) ?? []).filter((l) => l.cases > 0).map((l) => ({ o, l })))
    if (!rows.length) { setErr('ไม่มีรายการที่จำนวนมากกว่า 0'); return }
    const [yy, mm, dd] = shipDate.split('-')

    const sheet = rows.map(({ o, l }) => ({
      'ใบสั่ง': `P${o.id}`,
      'รหัสลูกค้า': o.cust_code,
      'ชื่อ': o.cust_name,
      'รหัสสินค้า': l.mat_code,
      'สินค้า': name(l),
      'ลัง': l.cases,
      'ชิ้นต่อลัง': l.case_pcs,
      'จำนวนชิ้น': l.cases * l.case_pcs,
      'หน่วย': l.items?.uom ?? '',
      'วันส่ง': `${dd}.${mm}.${yy}`,
      'เลข PO': o.po_no ?? (po[o.id] ?? ''),
      'หมายเหตุ': o.note ?? '',
    }))
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.json_to_sheet(sheet)
    ws['!cols'] = [8, 12, 32, 12, 42, 6, 10, 10, 7, 11, 13, 30].map((w) => ({ wch: w }))
    XLSX.utils.book_append_sheet(wb, ws, 'PTF')
    XLSX.writeFile(wb, `PTF_${tab}_${shipDate.replace(/-/g, '')}.xlsx`)

    const done = [...new Set(rows.map(({ o }) => o.id))]
    const { error } = await supabase.rpc('ptf_mark_exported', { p_ids: done })
    if (error) { setErr(`ออกไฟล์แล้ว แต่บันทึกสถานะ Export ไม่ได้: ${error.message}`); return }
    const now = new Date().toISOString()
    setOrders((os) => os.map((o) => done.includes(o.id)
      ? { ...o, exported_at: now, export_count: (o.export_count ?? 0) + 1 } : o))
    setMsg(`Export แล้ว ${done.length} ใบ — ใบเหล่านี้ขึ้นป้าย "Export แล้ว"`)
  }

  async function copyLink() {
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1600) }
    catch { setErr('คัดลอกไม่ได้ — เลือกข้อความลิงก์แล้วคัดลอกเอง') }
  }

  const sum = useMemo(() => {
    const sel = orders.filter((o) => picked.has(o.id))
    const ls = sel.flatMap((o) => byOrder.get(o.id) ?? [])
    return { n: sel.length, cases: ls.reduce((s, l) => s + l.cases, 0) }
  }, [orders, picked, byOrder])

  const editable = tab === 'รอเปิดPO'
  const notExported = orders.filter((o) => !o.exported_at)
  const allPicked = orders.length > 0 && orders.every((o) => picked.has(o.id))
  const depotCases = (l: Line) => {
    const p = depot.qty.get(l.mat_code)
    return p === undefined ? undefined : Math.floor(Math.max(p, 0) / Math.max(l.case_pcs, 1))
  }

  return (
    <>
      <h2>ใบสั่ง PTF</h2>
      <p className="lede">
        PTF สั่งเองผ่านลิงก์เป็นลัง · คลังแก้จำนวน Export แล้วใส่เลข PO ยืนยัน · ไม่นับในการคำนวณเติมสถานี
      </p>

      <div className="card">
        <div className="spread" style={{ flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ marginBottom: 2 }}>ลิงก์สำหรับ PTF</h3>
            <code style={{ fontSize: 12.5, color: 'var(--ink-2)', overflowWrap: 'anywhere' }}>{link}</code>
            <p className="hint" style={{ margin: '4px 0 0' }}>
              เปิดแล้วเข้าหน้า PTF เลย ไม่ต้องกดเลือกประเภท · ไม่ต้องล็อกอิน — ใครมีลิงก์ก็สั่งในนามรายไหนก็ได้ ตรวจก่อนเปิด PO ทุกครั้ง
            </p>
          </div>
          <button className="btn ghost" onClick={copyLink}>{copied ? 'คัดลอกแล้ว' : 'คัดลอกลิงก์'}</button>
        </div>
      </div>

      <div className="row" style={{ gap: 8, marginBottom: 14 }}>
        {TABS.map(([k, l]) => (
          <button key={k} className={`btn ${tab === k ? '' : 'ghost'}`} onClick={() => setTab(k)}>
            {l}{counts[k] ? ` ${counts[k]}` : ''}
          </button>
        ))}
      </div>

      {err && <div className="note bad" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="note good" style={{ marginBottom: 12 }}>{msg}</div>}

      <div className="card">
        <div className="spread" style={{ flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
          <div>
            <h3 style={{ marginBottom: 2 }}>{TABS.find(([k]) => k === tab)?.[1]} <small style={{ color: 'var(--ink-3)' }}>{orders.length} ใบ</small></h3>
            <p className="hint" style={{ margin: 0 }}>
              {tab === 'รอเปิดPO' && 'แก้จำนวนลังในช่อง "ส่งจริง" (0 = ตัดรายการ) · ติ๊กใบที่จะเปิด PO ใส่เลข PO แล้วกดยืนยัน'}
              {tab === 'รอจัดส่ง' && 'ติ๊กใบที่ส่งแล้ว กดจัดส่งแล้ว · เกิน 7 วันนับจากเปิด PO จะขึ้นจัดส่งเสร็จเอง'}
              {(tab === 'จัดส่งแล้ว' || tab === 'ยกเลิก') && '60 วันล่าสุด'}
            </p>
          </div>
          {orders.length > 0 && tab !== 'ยกเลิก' && (
            <div className="row" style={{ gap: 8 }}>
              <label className="row" style={{ gap: 6, fontSize: 13 }}>
                วันส่ง <input type="date" value={shipDate} onChange={(e) => setShipDate(e.target.value)} />
              </label>
              <button className="btn ghost" onClick={exportXlsx}>
                Export{picked.size ? ` ${picked.size} ใบ` : 'ทั้งหมด'}
              </button>
              {(tab === 'รอเปิดPO' || tab === 'รอจัดส่ง') && (askCancel ? (
                <>
                  <input type="text" placeholder="เหตุผล (ลูกค้าจะเห็น)" value={reason}
                    onChange={(e) => setReason(e.target.value)} style={{ width: 200 }} />
                  <button className="btn ghost" onClick={() => setAskCancel(false)}>ไม่ยกเลิก</button>
                  <button className="btn" style={{ background: 'var(--alarm)' }} onClick={cancel} disabled={busy}>
                    ยืนยันยกเลิก {picked.size} ใบ
                  </button>
                </>
              ) : (
                <>
                  <button className="btn ghost" disabled={!picked.size} onClick={() => setAskCancel(true)}>
                    ยกเลิก{picked.size ? ` ${picked.size} ใบ` : 'ที่ติ๊ก'}
                  </button>
                  {tab === 'รอเปิดPO' ? (
                    <button className="btn" disabled={!picked.size || busy} onClick={openPo}>
                      ยืนยันเปิด PO{picked.size ? ` ${picked.size} ใบ` : ''}
                    </button>
                  ) : (
                    <button className="btn" disabled={!picked.size || busy} onClick={deliver}>
                      จัดส่งแล้ว{picked.size ? ` ${picked.size} ใบ` : ''}
                    </button>
                  )}
                </>
              ))}
            </div>
          )}
        </div>
        {orders.length > 0 && tab !== 'ยกเลิก' && (
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <span className="hint" style={{ margin: 0 }}>
              Export แล้ว {orders.length - notExported.length} · ยังไม่ Export {notExported.length}
              {picked.size > 0 && ` · เลือกไว้ ${sum.n} ใบ ${n0(sum.cases)} ลัง`}
            </span>
            {notExported.length > 0 && (
              <button className="btn ghost" style={{ padding: '3px 12px', fontSize: 12.5 }}
                onClick={() => setPicked(new Set(notExported.map((o) => o.id)))}>
                เลือกเฉพาะที่ยังไม่ Export
              </button>
            )}
          </div>
        )}

        {orders.length === 0 ? (
          <div className="note" style={{ marginTop: 14 }}>ไม่มีใบในสถานะนี้</div>
        ) : (
          <div className="tw" style={{ marginTop: 14, maxHeight: '64vh' }}>
            <table>
              <thead>
                <tr>
                  <th style={{ width: 34 }}>
                    {tab !== 'ยกเลิก' && (
                      <input type="checkbox" checked={allPicked} aria-label="เลือกทั้งหมด"
                        onChange={() => setPicked(allPicked ? new Set() : new Set(orders.map((o) => o.id)))} />
                    )}
                  </th>
                  <th>ใบ / ลูกค้า</th>
                  <th>สั่งเมื่อ</th>
                  <th className="num">รายการ</th>
                  <th className="num">ลัง</th>
                  <th>ต้องดู</th>
                  <th>{tab === 'รอเปิดPO' ? 'เลข PO' : 'PO'}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => {
                  const ls = byOrder.get(o.id) ?? []
                  const cases = ls.reduce((s, l) => s + l.cases, 0)
                  const short = ls.filter((l) => {
                    const d = depotCases(l)
                    return l.cases > 0 && d !== undefined && l.cases > d
                  }).length
                  const isOpen = open.has(o.id)
                  return (
                    <Fragment key={o.id}>
                      <tr>
                        <td>
                          {tab !== 'ยกเลิก' && (
                            <input type="checkbox" checked={picked.has(o.id)} aria-label={`เลือกใบ P${o.id}`}
                              onChange={() => toggle(picked, o.id, setPicked)} />
                          )}
                        </td>
                        <td>
                          <strong>P{o.id}</strong> {o.cust_name}
                          <div className="hint" style={{ margin: 0 }}>
                            {o.cust_code}
                            {o.exported_at && (
                              <span className="tag ok" style={{ marginLeft: 8 }}
                                title={`Export ล่าสุด ${when(o.exported_at)}${o.export_count > 1 ? ` · ทั้งหมด ${o.export_count} ครั้ง` : ''}`}>
                                Export แล้ว {when(o.exported_at)}{o.export_count > 1 ? ` ×${o.export_count}` : ''}
                              </span>
                            )}
                          </div>
                          {o.note && <div style={{ fontSize: 12.5, color: 'var(--ink-2)', marginTop: 2 }}>หมายเหตุ: {o.note}</div>}
                          {o.cancel_reason && <div style={{ fontSize: 12.5, color: 'var(--alarm)', marginTop: 2 }}>ยกเลิก: {o.cancel_reason}</div>}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          {when(o.created_at)}
                          {tab === 'รอจัดส่ง' && (
                            <div className="hint" style={{ margin: 0 }}>
                              เปิด PO {daysSince(o.po_at)} วัน · ขึ้นจัดส่งเสร็จเองในอีก {Math.max(0, 7 - daysSince(o.po_at))} วัน
                            </div>
                          )}
                        </td>
                        <td className="num">{ls.length}</td>
                        <td className="num"><strong>{n0(cases)}</strong></td>
                        <td>{short > 0 && <span className="tag oil">เกินที่คลังมี {short}</span>}</td>
                        <td>
                          {tab === 'รอเปิดPO' ? (
                            <input type="text" value={po[o.id] ?? ''} placeholder="4500…" style={{ width: 130 }}
                              onChange={(e) => {
                                setPo({ ...po, [o.id]: e.target.value })
                                if (e.target.value && !picked.has(o.id)) setPicked(new Set(picked).add(o.id))
                              }} />
                          ) : (o.po_no ?? '—')}
                        </td>
                        <td>
                          <button className="btn ghost" style={{ padding: '3px 12px' }}
                            onClick={() => toggle(open, o.id, setOpen)}>{isOpen ? 'ซ่อน' : 'ดู'}</button>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr>
                          <td></td>
                          <td colSpan={7} style={{ paddingTop: 0 }}>
                            <table style={{ fontSize: 12.5 }}>
                              <thead>
                                <tr>
                                  <th>สินค้า</th>
                                  <th className="num">ลังละ</th>
                                  <th className="num" title={depot.date ? `WMS ณ ${depot.date}` : 'ยังไม่มีไฟล์ WMS'}>คลังมี (ลัง)</th>
                                  <th className="num">ลูกค้าสั่ง</th>
                                  <th className="num">{editable ? 'ส่งจริง (ลัง)' : 'ส่ง (ลัง)'}</th>
                                  <th className="num">ชิ้น</th>
                                </tr>
                              </thead>
                              <tbody>
                                {ls.map((l) => {
                                  const d = depotCases(l)
                                  return (
                                    <tr key={l.id}>
                                      <td>{name(l)}<div className="hint" style={{ margin: 0 }}>{l.mat_code}</div></td>
                                      <td className="num">{n0(l.case_pcs)} {l.items?.uom ?? ''}</td>
                                      <td className="num">
                                        {depot.date === null ? '—'
                                          : d === undefined ? <span className="hint" style={{ margin: 0 }}>ไม่มีในไฟล์</span>
                                            : d <= 0 ? <span className="tag alarm">หมด</span>
                                              : <span className={l.cases > d ? 'so-short' : undefined}>{n0(d)}</span>}
                                      </td>
                                      <td className="num">{n0(l.cases_req)}</td>
                                      <td className="num">
                                        {editable ? (
                                          <input className="so-qty" inputMode="numeric" aria-label={`ส่งจริง ${name(l)}`}
                                            value={edit[l.id] ?? String(l.cases)}
                                            onChange={(e) => setEdit({ ...edit, [l.id]: e.target.value.replace(/[^\d]/g, '') })}
                                            onBlur={() => saveQty(l)}
                                            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
                                        ) : <strong>{n0(l.cases)}</strong>}
                                      </td>
                                      <td className="num">
                                        {l.cases > 0 ? n0(l.cases * l.case_pcs) : <span className="hint" style={{ margin: 0 }}>ตัดออก</span>}
                                      </td>
                                    </tr>
                                  )
                                })}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Customers onError={setErr} />
    </>
  )
}

/** รายชื่อ PTF — เพิ่ม แก้ชื่อ ปิด/เปิด (ปิดแล้วไม่ขึ้นในหน้าสั่ง แต่ใบเก่ายังอยู่) */
function Customers({ onError }: { onError: (m: string) => void }) {
  const [list, setList] = useState<Cust[]>([])
  const [code, setCode] = useState('')
  const [nm, setNm] = useState('')
  const [q, setQ] = useState('')
  const [names, setNames] = useState<Record<string, string>>({})

  useEffect(() => { void load() }, [])
  async function load() {
    const { data, error } = await supabase.from('ptf_customers')
      .select('cust_code, cust_name, is_active').order('cust_name')
    if (error) { onError(error.message); return }
    setList((data ?? []) as Cust[])
  }
  async function saveOne(c: string, n: string, active: boolean) {
    const { error } = await supabase.rpc('ptf_customer_save', { p_code: c, p_name: n, p_active: active })
    if (error) { onError(error.message); return false }
    await load(); return true
  }
  async function add() {
    if (await saveOne(code.trim(), nm.trim(), true)) { setCode(''); setNm('') }
  }

  const t = q.trim().toLowerCase()
  const shown = list.filter((c) => !t || `${c.cust_code} ${c.cust_name}`.toLowerCase().includes(t))
  const active = list.filter((c) => c.is_active).length

  return (
    <details className="card">
      <summary style={{ cursor: 'pointer' }}>
        <strong>รายชื่อ PTF</strong> <span className="hint">ใช้งาน {active} · ปิด {list.length - active}</span>
      </summary>
      <div className="row" style={{ gap: 8, marginTop: 14 }}>
        <input type="text" inputMode="numeric" placeholder="รหัส 1100xxxx" value={code}
          onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, ''))} style={{ width: 140 }} />
        <input type="text" placeholder="ชื่อ เช่น หจก.…" value={nm}
          onChange={(e) => setNm(e.target.value)} style={{ flex: 1, minWidth: 200 }} />
        <button className="btn" disabled={!code || !nm.trim()} onClick={add}>เพิ่ม / แก้</button>
        <input type="search" placeholder="ค้นหา" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 180 }} />
      </div>
      <p className="hint" style={{ margin: '6px 0 0' }}>ใส่รหัสที่มีอยู่แล้วจะแก้ชื่อรายนั้น · แก้ชื่อในตารางได้เลย กด Enter หรือคลิกที่อื่นเพื่อบันทึก</p>
      <div className="tw" style={{ marginTop: 10, maxHeight: '50vh' }}>
        <table>
          <thead><tr><th>รหัส</th><th>ชื่อ</th><th>สถานะ</th></tr></thead>
          <tbody>
            {shown.map((c) => (
              <tr key={c.cust_code} style={c.is_active ? undefined : { opacity: .55 }}>
                <td style={{ fontFamily: 'var(--mono)' }}>{c.cust_code}</td>
                <td>
                  <input type="text" value={names[c.cust_code] ?? c.cust_name} style={{ width: '100%' }}
                    aria-label={`ชื่อ ${c.cust_code}`}
                    onChange={(e) => setNames({ ...names, [c.cust_code]: e.target.value })}
                    onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                    onBlur={async () => {
                      const v = names[c.cust_code]
                      if (v === undefined || v.trim() === c.cust_name) return
                      await saveOne(c.cust_code, v, c.is_active)
                      setNames((ns) => { const n = { ...ns }; delete n[c.cust_code]; return n })
                    }} />
                </td>
                <td>
                  <button className={`btn ${c.is_active ? 'ghost' : ''}`} style={{ padding: '3px 12px' }}
                    onClick={() => saveOne(c.cust_code, c.cust_name, !c.is_active)}>
                    {c.is_active ? 'ใช้งาน · กดเพื่อปิด' : 'ปิดอยู่ · กดเพื่อเปิด'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

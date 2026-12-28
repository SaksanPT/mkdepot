import { Fragment, useEffect, useMemo, useState } from 'react'
import * as XLSX from 'xlsx'
import { supabase } from '../lib/supabase'

/* ────────────────────────────────────────────────────────────────────
   ใบสั่งจากสถานี — หน้าคลัง
   รอเปิด PO: แก้จำนวน → ออกไฟล์ PO → ใส่เลข PO แล้วยืนยัน
   รอจัดส่ง: ติ๊กจัดส่งแล้ว (เกิน 7 วันนับจากเปิด PO ระบบถือว่าจัดส่งแล้วเอง)
   ใบที่เปิด PO แล้วถูกนับเป็นของกำลังมาในการคำนวณเติมรายวัน
                                                                      */

interface Order {
  id: number; plant_code: string; branch_name: string; shipto_name: string
  status: string; status_eff: string; note: string | null
  created_at: string; po_no: string | null; po_at: string | null
  delivered_eff: string | null; cancelled_at: string | null; cancel_reason: string | null
  exported_at: string | null; export_count: number
}
interface Line {
  id: number; order_id: number; mat_code: string; qty_req: number; qty: number
  class_fix: string | null; stock_pcs: number | null; spd: number | null
  doh_before: number | null; doh_after: number | null
  /** ส่งไปกับรอบเติมแล้ว / คลังตัดส่วนที่เหลือ (migration_77) */
  qty_shipped?: number; cancelled_at?: string | null
  items: { template_descr: string | null; desc_th: string | null; uom: string | null; exclude_from_template: boolean | null } | null
}

type Tab = 'รอเปิดPO' | 'รอจัดส่ง' | 'จัดส่งแล้ว' | 'ยกเลิก'
/** จำนวนที่ยังต้องส่ง: หักที่ส่งไปกับรอบเติมแล้ว · ถูกตัด = 0 */
const leftOf = (l: Line) => (l.cancelled_at ? 0 : Math.max(l.qty - (l.qty_shipped ?? 0), 0))
const TABS: [Tab, string][] = [
  ['รอเปิดPO', 'รอเปิด PO'], ['รอจัดส่ง', 'รอจัดส่ง'], ['จัดส่งแล้ว', 'จัดส่งแล้ว'], ['ยกเลิก', 'ยกเลิก'],
]
const DOH_MAX = 40

const n0 = (v: number | null | undefined) => (v ?? 0).toLocaleString('th-TH', { maximumFractionDigits: 0 })
const n1 = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : v.toLocaleString('th-TH', { maximumFractionDigits: 1 })
const cls = (c: string | null) => (c ? c.replace('Class ', '') : '')
const clsKey = (c: string | null) => (c === 'Class A' ? 'a' : c === 'Class B' ? 'b' : c === 'Class C' ? 'c' : 'x')
const name = (l: Line) => l.items?.template_descr ?? l.items?.desc_th ?? l.mat_code
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString('th-TH', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
}) : '—'
const daysSince = (iso: string | null) => iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : 0
const todayISO = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const afterOf = (l: Line, q: number) => (l.spd && l.spd > 0 ? ((l.stock_pcs ?? 0) + q) / l.spd : null)

export default function StationOrders() {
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

  const link = `${window.location.origin}${window.location.pathname}#order`

  useEffect(() => { void load() }, [tab])

  async function load() {
    setErr(''); setPicked(new Set()); setAskCancel(false)
    const since = new Date(Date.now() - 60 * 86400000).toISOString()
    const done = tab === 'จัดส่งแล้ว' || tab === 'ยกเลิก'
    let qy = supabase.from('v_station_orders').select('*').eq('status_eff', tab)
      .order('created_at', { ascending: !done })
    if (done) qy = qy.gte('created_at', since)
    const [o, c] = await Promise.all([
      qy.limit(500),
      supabase.from('v_station_orders').select('status_eff').in('status_eff', ['รอเปิดPO', 'รอจัดส่ง']),
    ])
    if (o.error) { setErr(o.error.message); return }
    const list = (o.data ?? []) as Order[]
    setOrders(list)
    const cc: Record<string, number> = {}
    ;((c.data ?? []) as { status_eff: string }[]).forEach((r) => { cc[r.status_eff] = (cc[r.status_eff] ?? 0) + 1 })
    setCounts(cc)
    if (list.length === 0) { setLines([]); return }
    const l = await supabase.from('station_order_lines')
      .select('id, order_id, mat_code, qty_req, qty, class_fix, stock_pcs, spd, doh_before, doh_after, qty_shipped, cancelled_at, items(template_descr, desc_th, uom, exclude_from_template)')
      .in('order_id', list.map((x) => x.id)).order('id')
    if (l.error) { setErr(l.error.message); return }
    const ls = (l.data ?? []) as unknown as Line[]
    setLines(ls)
    // ของในคลังจากไฟล์ WMS ล่าสุด ไว้ดูตอนแก้จำนวน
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
    if (q === l.qty) { setEdit((e) => { const n = { ...e }; delete n[l.id]; return n }); return }
    const { error } = await supabase.rpc('so_update_qty', { p_line_id: l.id, p_qty: q })
    if (error) { setErr(error.message); return }
    setLines((ls) => ls.map((x) => x.id === l.id ? { ...x, qty: q, doh_after: afterOf(x, q) } : x))
    setEdit((e) => { const n = { ...e }; delete n[l.id]; return n })
  }

  async function openPo() {
    const items = [...picked].map((id) => ({ id, po_no: (po[id] ?? '').trim() }))
    if (!items.length) return
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('so_open_po', { p_items: items })
    setBusy(false)
    if (error) { setErr(error.message); return }
    const noPo = items.filter((i) => !i.po_no).length
    setMsg(`เปิด PO แล้ว ${(data as number) ?? 0} ใบ — สถานีเห็นสถานะ "เปิด PO แล้ว รอจัดส่ง" และนับเป็นของกำลังมาในการคำนวณเติมแล้ว` +
      (noPo ? ` · ${noPo} ใบไม่ได้ใส่เลข PO` : ''))
    await load()
  }

  async function deliver() {
    if (!picked.size) return
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('so_deliver', { p_ids: [...picked] })
    setBusy(false)
    if (error) { setErr(error.message); return }
    setMsg(`บันทึกจัดส่งแล้ว ${(data as number) ?? 0} ใบ — สถานีเห็นสถานะจัดส่งเสร็จ`)
    await load()
  }

  async function cancel() {
    if (!picked.size) return
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('so_cancel', { p_ids: [...picked], p_reason: reason })
    setBusy(false); setAskCancel(false); setReason('')
    if (error) { setErr(error.message); return }
    setMsg(`ยกเลิกแล้ว ${(data as number) ?? 0} ใบ — สถานีเห็นสถานะยกเลิกพร้อมเหตุผล`)
    await load()
  }

  /** ออกไฟล์ PO แบบเดียวกับหน้าคำนวณยอดเติม (25 คอลัมน์) */
  async function exportPo() {
    const ids = picked.size ? [...picked] : orders.map((o) => o.id)
    const sel = orders.filter((o) => ids.includes(o.id))
    if (!sel.length) return
    const { data: cfgRows } = await supabase.from('template_config').select('key, value')
    const cfg = Object.fromEntries(((cfgRows ?? []) as { key: string; value: string }[]).map((c) => [c.key, c.value]))
    const [yy, mm, dd] = shipDate.split('-')
    const d = `${dd}.${mm}.${yy}`

    const rows = sel
      .slice().sort((a, b) => a.branch_name.localeCompare(b.branch_name, 'th'))
      .flatMap((o) => (byOrder.get(o.id) ?? []).filter((l) => leftOf(l) > 0).map((l) => ({ o, l })))
    const main = rows.filter(({ l }) => !l.items?.exclude_from_template)
    const off = rows.filter(({ l }) => l.items?.exclude_from_template)
    if (!main.length && !off.length) { setErr('ไม่มีรายการที่จำนวนมากกว่า 0'); return }

    const groups = new Map<string, number>()
    const tpl = main.map(({ o, l }) => {
      if (!groups.has(o.plant_code)) groups.set(o.plant_code, groups.size + 1)
      return {
        'UDC_POTYPE': cfg['UDC_POTYPE'] ?? 'ZIN3',
        'UDC_Vendor_Code': cfg['UDC_Vendor_Code'] ?? 'Z1101',
        'Descr': cfg['Descr'] ?? '',
        'Pur org': cfg['Pur org'] ?? '1000',
        'Pur group': cfg['Pur group'] ?? '140',
        'Currency': cfg['Currency'] ?? 'THB',
        '*PO GROUP': groups.get(o.plant_code),
        'Multi Group': '',
        'Sequence No.': cfg['Sequence No.'] ?? '1',
        '': o.plant_code,
        ' ': o.shipto_name,
        '*ITEM': l.mat_code,
        'Item Descr': name(l),
        'QTY(TransferUOM)': leftOf(l),
        'UOM': l.items?.uom ?? '',
        'UDC_FREEMARK': '',
        'SchedShipDate': d,
        'SCHEDARRIVDATE': d,
        'UDC_STORLOC': cfg['UDC_STORLOC'] ?? '4001',
        'UDC_TAXCODE': cfg['UDC_TAXCODE'] ?? 'V7',
        'UDC_VALUTYPE': '',
        'UDC_SHIPPOINT': '',
        'UDC_TRUCKSIZE': '',
        '*Shipto': '',
        'UDC_SEPARATE': '',
      }
    })
    const wb = XLSX.utils.book_new()
    if (tpl.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(tpl), 'template')
    if (off.length) {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(off.map(({ o, l }) => ({
        'ใบสั่ง': o.id, 'รหัสสาขา': o.plant_code, 'สาขา': o.branch_name,
        'รหัสสินค้า': l.mat_code, 'สินค้า': name(l), 'จำนวน': leftOf(l), 'หน่วย': l.items?.uom ?? '',
      }))), 'สั่งแยก')
    }
    XLSX.writeFile(wb, `PO_สถานีสั่ง_${tab}_${shipDate.replace(/-/g, '')}.xlsx`)

    // จำว่าใบไหนออกไฟล์ไปแล้ว
    const done = [...new Set(rows.map(({ o }) => o.id))]
    const { error } = await supabase.rpc('so_mark_exported', { p_ids: done })
    if (error) { setErr(`ออกไฟล์แล้ว แต่บันทึกสถานะ Export ไม่ได้: ${error.message}`); return }
    const now = new Date().toISOString()
    setOrders((os) => os.map((o) => done.includes(o.id)
      ? { ...o, exported_at: now, export_count: (o.export_count ?? 0) + 1 } : o))
    setMsg(`Export template แล้ว ${done.length} ใบ — ใบเหล่านี้ขึ้นป้าย "Export แล้ว"`)
  }

  async function copyLink() {
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1600) }
    catch { setErr('คัดลอกไม่ได้ — เลือกข้อความลิงก์แล้วคัดลอกเอง') }
  }

  const sum = useMemo(() => {
    const sel = orders.filter((o) => picked.has(o.id))
    const ls = sel.flatMap((o) => byOrder.get(o.id) ?? [])
    return { n: sel.length, pcs: ls.reduce((s, l) => s + l.qty, 0) }
  }, [orders, picked, byOrder])

  const editable = tab === 'รอเปิดPO'
  const notExported = orders.filter((o) => !o.exported_at)
  const allPicked = orders.length > 0 && orders.every((o) => picked.has(o.id))

  return (
    <>
      <h2>ใบสั่งจากสถานี</h2>
      <p className="lede">
        สถานีสั่งเองผ่านลิงก์ · คลังแก้จำนวน ออกไฟล์ PO แล้วใส่เลข PO ยืนยัน · เปิด PO แล้วนับเป็นของกำลังมาในการคำนวณเติมรายวัน
      </p>

      <div className="card">
        <div className="spread" style={{ flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ marginBottom: 2 }}>ลิงก์สำหรับสถานี</h3>
            <code style={{ fontSize: 12.5, color: 'var(--ink-2)', overflowWrap: 'anywhere' }}>{link}</code>
            <p className="hint" style={{ margin: '4px 0 0' }}>
              เปิดได้โดยไม่ต้องล็อกอิน — ใครมีลิงก์ก็สั่งในนามสถานีไหนก็ได้ ตรวจก่อนเปิด PO ทุกครั้ง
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
              {tab === 'รอเปิดPO' && 'แก้จำนวนในช่อง "ส่งจริง" (0 = ตัดรายการ) · ติ๊กใบที่จะเปิด PO ใส่เลข PO แล้วกดยืนยัน'}
              {tab === 'รอจัดส่ง' && 'ติ๊กใบที่ส่งถึงสถานีแล้ว กดจัดส่งแล้ว · เกิน 7 วันนับจากเปิด PO จะขึ้นจัดส่งเสร็จเอง'}
              {(tab === 'จัดส่งแล้ว' || tab === 'ยกเลิก') && '60 วันล่าสุด'}
            </p>
          </div>
          {orders.length > 0 && tab !== 'ยกเลิก' && (
            <div className="row" style={{ gap: 8 }}>
              {/* ออกไฟล์ template ได้ทุกสถานะ (ยกเว้นยกเลิก) แบบเดียวกับหน้าคำนวณยอดเติม */}
              <label className="row" style={{ gap: 6, fontSize: 13 }}>
                วันส่ง <input type="date" value={shipDate} onChange={(e) => setShipDate(e.target.value)} />
              </label>
              <button className="btn ghost" onClick={exportPo}>
                Export template{picked.size ? ` ${picked.size} ใบ` : 'ทั้งหมด'}
              </button>
              {(tab === 'รอเปิดPO' || tab === 'รอจัดส่ง') && (askCancel ? (
                <>
                  <input type="text" placeholder="เหตุผล (สถานีจะเห็น)" value={reason}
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
              {picked.size > 0 && ` · เลือกไว้ ${sum.n} ใบ ${n0(sum.pcs)} ชิ้น`}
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
                  <th>ใบ / สถานี</th>
                  <th>สั่งเมื่อ</th>
                  <th className="num">รายการ</th>
                  <th className="num">ชิ้น</th>
                  <th>ต้องดู</th>
                  <th>{tab === 'รอเปิดPO' ? 'เลข PO' : 'PO'}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => {
                  const ls = byOrder.get(o.id) ?? []
                  const pcs = ls.reduce((s, l) => s + l.qty, 0)
                  const cC = ls.filter((l) => l.class_fix === 'Class C' && l.qty > 0).length
                  const cD = ls.filter((l) => l.qty > 0 && (!(l.spd && l.spd > 0) || (afterOf(l, l.qty) ?? 0) > DOH_MAX)).length
                  const isOpen = open.has(o.id)
                  return (
                    <Fragment key={o.id}>
                      <tr>
                        <td>
                          {tab !== 'ยกเลิก' && (
                            <input type="checkbox" checked={picked.has(o.id)} aria-label={`เลือกใบ ${o.id}`}
                              onChange={() => toggle(picked, o.id, setPicked)} />
                          )}
                        </td>
                        <td>
                          <strong>#{o.id}</strong> {o.branch_name}
                          <div className="hint" style={{ margin: 0 }}>
                            {o.plant_code}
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
                        <td className="num"><strong>{n0(pcs)}</strong></td>
                        <td>
                          <div className="row" style={{ gap: 4 }}>
                            {cC > 0 && <span className="tag alarm">Class C {cC}</span>}
                            {cD > 0 && <span className="tag oil">DOH เกิน {cD}</span>}
                          </div>
                        </td>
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
                                  <th>สินค้า</th><th>คลาส</th>
                                  <th className="num">คงเหลือ</th><th className="num">ขาย/วัน</th>
                                  <th className="num">DOH ก่อน</th>
                                  <th className="num" title={depot.date ? `WMS ณ ${depot.date}` : 'ยังไม่มีไฟล์ WMS'}>คลังมี</th>
                                  <th className="num">สถานีสั่ง</th>
                                  <th className="num">{editable ? 'ส่งจริง' : 'ส่ง'}</th><th className="num">DOH หลังส่ง</th>
                                </tr>
                              </thead>
                              <tbody>
                                {ls.map((l) => {
                                  const a = l.qty > 0 ? afterOf(l, l.qty) : null
                                  const over = l.qty > 0 && (!(l.spd && l.spd > 0) || (a ?? 0) > DOH_MAX)
                                  return (
                                    <tr key={l.id} className={`so-row ${clsKey(l.class_fix)}`}>
                                      <td>{name(l)}<div className="hint" style={{ margin: 0 }}>{l.mat_code}</div></td>
                                      <td><span className={`so-cls sm ${clsKey(l.class_fix)}`}>{cls(l.class_fix) || '—'}</span></td>
                                      <td className="num">{n0(l.stock_pcs)}</td>
                                      <td className="num">{n1(l.spd)}</td>
                                      <td className="num">{l.doh_before === null ? 'ไม่มียอดขาย' : n1(l.doh_before)}</td>
                                      <td className="num">
                                        {depot.date === null ? '—' : (() => {
                                          const dq = depot.qty.get(l.mat_code)
                                          if (dq === undefined) return <span className="hint" style={{ margin: 0 }}>ไม่มีในไฟล์</span>
                                          if (dq <= 0) return <span className="tag alarm">หมด</span>
                                          return <span className={l.qty > dq ? 'so-short' : undefined}>{n0(dq)}</span>
                                        })()}
                                      </td>
                                      <td className="num">{n0(l.qty_req)}</td>
                                      <td className="num">
                                        {editable ? (
                                          <input className="so-qty" inputMode="numeric" aria-label={`ส่งจริง ${name(l)}`}
                                            value={edit[l.id] ?? String(l.qty)}
                                            onChange={(e) => setEdit({ ...edit, [l.id]: e.target.value.replace(/[^\d]/g, '') })}
                                            onBlur={() => saveQty(l)}
                                            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
                                        ) : (
                                          <strong>{n0(l.qty)}</strong>
                                        )}
                                        {(l.qty_shipped ?? 0) > 0 && (
                                          <div className="hint" style={{ margin: 0, fontSize: 11 }}>
                                            ส่งรอบเติมแล้ว {n0(l.qty_shipped)}{leftOf(l) > 0 ? ` · เหลือ ${n0(leftOf(l))}` : ''}
                                          </div>
                                        )}
                                        {l.cancelled_at && <div style={{ color: 'var(--alarm)', fontSize: 11 }}>คลังตัดที่เหลือออก</div>}
                                      </td>
                                      <td className="num">
                                        {l.qty > 0
                                          ? <span className={`so-after${over ? ' over' : ''}`}>{a === null ? 'ไม่มียอดขาย' : n1(a)}</span>
                                          : <span className="hint" style={{ margin: 0 }}>ตัดออก</span>}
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
    </>
  )
}

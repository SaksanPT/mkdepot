import { useEffect, useMemo, useState } from 'react'
import { flushSync } from 'react-dom'
import { supabase } from '../lib/supabase'
import { Picker, type Option } from './ui'
import PtfOrder from './PtfOrder'

/* ────────────────────────────────────────────────────────────────────
   สั่งสินค้า — หน้าสำหรับสถานี (เปิดจากลิงก์ ไม่ต้องล็อกอิน)
   เลือกสถานี → กรอกจำนวนชิ้น → ดู DOH หลังสั่ง → สั่ง → ติดตามสถานะ
                                                                      */

interface Station { plant_code: string; branch_name: string; district: string | null; province: string | null }
interface Item {
  mat_code: string; item_name: string; class_fix: string | null; is_booster: boolean
  stock_pcs: number; spd: number; sales_30: number; doh: number | null
  pending_qty: number; snapshot_date: string
  /** ของในคลังจากไฟล์ WMS ล่าสุด · null = ไม่มีข้อมูล */
  depot_qty: number | null; depot_date: string | null
}
interface Near {
  mat_code: string; plant_code: string; branch_name: string
  stock_pcs: number; spd: number; doh: number | null; over_40: number
}
interface HLine {
  mat_code: string; item_name: string; class_fix: string | null; qty_req: number; qty: number
  /** ส่งไปกับรอบเติมแล้วกี่ชิ้น · คลังตัดรายการนี้ไหม · ส่งรอบไหนบ้าง (migration_77) */
  shipped?: number; cancelled?: boolean; trips?: { trip: string; qty: number }[] | null
}
interface Hist {
  id: number; created_at: string; status: string; po_no: string | null; po_at: string | null
  delivered_at: string | null; note: string | null; cancel_reason: string | null; lines: HLine[] | null
}

const DOH_MAX = 40
const KEY = 'mkdepot.order.station'
type Filter = 'all' | 'A' | 'B' | 'C' | 'mine'

const n0 = (v: number | null | undefined) => (v ?? 0).toLocaleString('th-TH', { maximumFractionDigits: 0 })
const n1 = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : v.toLocaleString('th-TH', { maximumFractionDigits: 1 })
const cls = (c: string | null) => (c ? c.replace('Class ', '') : '')
const clsKey = (c: string | null) => (c === 'Class A' ? 'a' : c === 'Class B' ? 'b' : c === 'Class C' ? 'c' : 'x')
const when = (iso: string) => new Date(iso).toLocaleString('th-TH', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
})
/** DOH หลังสั่ง · null = ไม่มียอดขาย คำนวณไม่ได้ */
const dohAfter = (it: Item, q: number) => (it.spd > 0 ? (it.stock_pcs + q) / it.spd : null)
const overDoh = (it: Item, q: number) => q > 0 && (it.spd <= 0 || (dohAfter(it, q) ?? 0) > DOH_MAX)

const STATUS_TONE: Record<string, string> = {
  'รอเปิดPO': 'oil', 'ส่งบางส่วน': 'blue', 'รอจัดส่ง': 'blue', 'จัดส่งแล้ว': 'ok', 'ยกเลิก': '',
}
const STATUS_TEXT: Record<string, string> = {
  'รอเปิดPO': 'รอเปิด PO', 'ส่งบางส่วน': 'ส่งบางส่วน ที่เหลือรอรอบหน้า',
  'รอจัดส่ง': 'เปิด PO แล้ว รอจัดส่ง', 'จัดส่งแล้ว': 'จัดส่งเสร็จ', 'ยกเลิก': 'ยกเลิก',
}
const dm = (iso: string) => { const [, m, d] = iso.split('-'); return `${Number(d)}/${Number(m)}` }

function load(): string {
  try { return localStorage.getItem(KEY) ?? '' } catch { return '' }
}

/** ประเภทผู้สั่ง: PTC OLP (สถานี มีคลาส/DOH) หรือ PTF (สั่งเป็นลัง) */
type Seg = 'olp' | 'ptf'
const SEG_KEY = 'mkdepot.order.seg'
/** ลิงก์ #order-ptf / #order-olp เข้าประเภทนั้นเลย ไม่งั้นใช้ที่เคยเลือกในเครื่องนี้ */
function loadSeg(): Seg | null {
  const h = window.location.hash
  if (h.startsWith('#order-ptf')) return 'ptf'
  if (h.startsWith('#order-olp')) return 'olp'
  try {
    const v = localStorage.getItem(SEG_KEY)
    if (v === 'olp' || v === 'ptf') return v
  } catch { /* ไม่เป็นไร */ }
  return load() ? 'olp' : null   // เคยเลือกสถานีไว้ก่อนมีปุ่มเลือกประเภท
}

function save(v: string) {
  try { localStorage.setItem(KEY, v) } catch { /* เบราว์เซอร์ไม่ให้เก็บ ก็ไม่เป็นไร */ }
}

export default function StationOrder() {
  const [stations, setStations] = useState<Station[]>([])
  const [plant, setPlant] = useState(load)
  const [items, setItems] = useState<Item[]>([])
  const [qty, setQty] = useState<Record<string, number>>({})
  const [note, setNote] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [near, setNear] = useState<Near[]>([])
  const [hist, setHist] = useState<Hist[]>([])
  /** ขั้นตอนยืนยัน: unit = ย้ำว่าสั่งเป็นชิ้น → warn = เตือน DOH เกิน / Class C / คลังไม่พอ (ถ้ามี) */
  const [step, setStep] = useState<null | 'unit' | 'warn'>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  /** ขั้นก่อนเลือกสถานี: เลือกประเภท → ปุ่มลอยหาย → ช่องค้นหาสถานี (เคยเลือกไว้ในเครื่องนี้ ข้ามไปเลย) */
  const [seg, setSeg] = useState<Seg | null>(loadSeg)
  const [stage, setStage] = useState<'seg' | 'leaving' | 'pick'>(() => (loadSeg() ? 'pick' : 'seg'))
  /** สลับหน้าแล้ว — ไม่ต้องเล่นแอนิเมชันเปิดแผงใหญ่ซ้ำ */
  const [moved, setMoved] = useState(false)

  useEffect(() => {
    void supabase.rpc('so_station_list').then(({ data, error }) => {
      if (error) { setErr(error.message); return }
      setStations((data ?? []) as Station[])
    })
  }, [])

  useEffect(() => {
    if (!plant) return
    save(plant)
    setQty({}); setNote(''); setMsg(''); setErr(''); setNear([])
    void loadStation(plant)
  }, [plant])

  async function loadStation(p: string) {
    const [it, h] = await Promise.all([
      supabase.rpc('so_station_items', { p_plant: p }),
      supabase.rpc('so_history', { p_plant: p }),
    ])
    if (it.error) { setErr(it.error.message); return }
    setItems((it.data ?? []) as Item[])
    setHist((h.data ?? []) as Hist[])
  }

  const options = useMemo<Option[]>(() => stations.map((s) => ({
    value: s.plant_code, label: s.branch_name, sub: s.district ?? s.plant_code,
  })), [stations])
  const station = stations.find((s) => s.plant_code === plant)

  /** เลือกประเภท — ปุ่มลอยขึ้นแล้วจางหาย จากนั้นค่อยโชว์ช่องค้นหา */
  function pickSeg(v: Seg) {
    if (stage !== 'seg') return
    setMoved(true)
    try { localStorage.setItem(SEG_KEY, v) } catch { /* ไม่เป็นไร */ }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setSeg(v); setStage('pick'); return }
    setStage('leaving')
    setTimeout(() => { setSeg(v); setStage('pick') }, 620)
  }

  /** ย้อนกลับไปเลือกประเภท (กดผิด) — ลืมสถานีที่จำไว้ในเครื่องด้วย */
  function back() {
    try { localStorage.removeItem(SEG_KEY); localStorage.removeItem(KEY) } catch { /* ไม่เป็นไร */ }
    if (window.location.hash !== '#order') {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#order`)
    }
    setPlant(''); setItems([]); setHist([]); setQty({}); setNote(''); setErr(''); setMsg('')
    setSeg(null); setStage('seg'); setMoved(true)
  }

  /** เลือกสถานี — ช่องค้นหาเลื่อนจากกลางจอไปมุมขวาบนแบบมอร์ฟ (เบราว์เซอร์ที่รองรับ) */
  function choose(v: string) {
    const go = () => setPlant(v)
    const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown }
    if (!plant && doc.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      doc.startViewTransition(() => flushSync(go))
    } else go()
  }

  const picked = useMemo(() => items.filter((it) => (qty[it.mat_code] ?? 0) > 0), [items, qty])
  const pickedKey = picked.map((p) => p.mat_code).sort().join(',')

  // สถานีในอำเภอเดียวกันที่มีของเกิน — ดึงใหม่เมื่อรายการที่กรอกเปลี่ยน
  useEffect(() => {
    if (!plant || !pickedKey) { setNear([]); return }
    const t = setTimeout(() => {
      void supabase.rpc('so_nearby', { p_plant: plant, p_mats: pickedKey.split(',') })
        .then(({ data }) => setNear((data ?? []) as Near[]))
    }, 500)
    return () => clearTimeout(t)
  }, [plant, pickedKey])

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase()
    return items.filter((it) => {
      if (filter === 'mine' && !(qty[it.mat_code] > 0)) return false
      if (filter !== 'all' && filter !== 'mine' && cls(it.class_fix) !== filter) return false
      if (t && !`${it.item_name} ${it.mat_code}`.toLowerCase().includes(t)) return false
      return true
    })
  }, [items, filter, q, qty])

  const count = (c: string) => items.filter((it) => cls(it.class_fix) === c).length
  const total = picked.reduce((s, it) => s + (qty[it.mat_code] ?? 0), 0)
  const warnDoh = picked.filter((it) => overDoh(it, qty[it.mat_code]))
  const warnC = picked.filter((it) => it.class_fix === 'Class C')
  const warnDepot = picked.filter((it) => it.depot_qty !== null && qty[it.mat_code] > it.depot_qty)

  function setLine(mat: string, v: string) {
    const n = Math.max(0, Math.min(100000, Math.floor(Number(v.replace(/[^\d]/g, '')) || 0)))
    setQty((cur) => ({ ...cur, [mat]: n }))
  }

  async function submit() {
    setBusy(true); setErr('')
    const lines = picked.map((it) => ({ mat_code: it.mat_code, qty: qty[it.mat_code] }))
    const { data, error } = await supabase.rpc('so_submit', { p_plant: plant, p_lines: lines, p_note: note })
    setBusy(false); setStep(null)
    if (error) { setErr(error.message); return }
    setMsg(`ส่งใบสั่งเลขที่ ${data} แล้ว · ${picked.length} รายการ ${n0(total)} ชิ้น — ดูสถานะได้ที่ประวัติการสั่งด้านล่าง`)
    setQty({}); setNote('')
    await loadStation(plant)
  }

  const nearBy = useMemo(() => {
    const m = new Map<string, Near[]>()
    near.forEach((n) => m.set(n.mat_code, [...(m.get(n.mat_code) ?? []), n]))
    return m
  }, [near])

  if (seg === 'ptf' && stage === 'pick') return <PtfOrder onBack={back} again={moved} />

  return (
    <div className={`so-wrap${moved ? ' again' : ''}`}>
      <header className="so-head">
        <div className="row" style={{ gap: 12 }}>
          <span className="logo" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
              <path d="M4 17V9m0 0 8-5 8 5m-16 0 8 5 8-5m0 0v8m-8 5v-8" stroke="currentColor"
                strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <div>
            <h2 style={{ margin: 0 }}>สั่งสินค้า</h2>
            <div className="hint" style={{ margin: 0 }}>คลังแม่กลอง · {seg === 'olp' && stage === 'pick' ? 'สำหรับ PTC OLP' : 'สำหรับสถานี'}</div>
          </div>
        </div>
        {plant && (
          <div className="so-pick">
            <span className="hint" style={{ margin: 0 }}>สถานี</span>
            <div className="so-picker">
              <Picker options={options} value={plant} onChange={choose} width={340}
                placeholder="พิมพ์ชื่อหรือรหัสสถานี" />
            </div>
            <button type="button" className="btn ghost so-back-sm" onClick={back}>← เปลี่ยนประเภท</button>
          </div>
        )}
      </header>

      {err && <div className="note bad" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="note good" style={{ marginBottom: 12 }}>{msg}</div>}

      {!plant && stage !== 'pick' && (
        <section className={`so-hero so-seg${stage === 'leaving' ? ' leaving' : ''}`} aria-labelledby="so-seg-title">
          <h3 id="so-seg-title">สั่งสินค้าสำหรับ</h3>
          <p className="hint">เลือกประเภทสถานีของคุณก่อน</p>
          <div className="so-seg-btns">
            <button type="button" className="so-seg-btn" onClick={() => pickSeg('olp')} disabled={stage === 'leaving'}>
              <span className="so-seg-k">สำหรับ</span>
              <span className="so-seg-v">PTC OLP</span>
            </button>
            <button type="button" className="so-seg-btn alt" onClick={() => pickSeg('ptf')} disabled={stage === 'leaving'}>
              <span className="so-seg-k">สำหรับ</span>
              <span className="so-seg-v">PTF</span>
            </button>
          </div>
        </section>
      )}

      {!plant && stage === 'pick' && seg === 'olp' && (
        <section className="so-hero so-hero-in" aria-labelledby="so-hero-title">
          <button type="button" className="so-back" onClick={back}>← ย้อนกลับ</button>
          <h3 id="so-hero-title">เลือกสถานีของคุณ</h3>
          <p className="hint">พิมพ์ชื่อหรือรหัสสถานี เช่น เขาย้อย หรือ S196 แล้วเลือกจากรายการ</p>
          <div className="so-picker big">
            <Picker options={options} value={plant} onChange={choose} width={560}
              placeholder="ค้นหาสถานี…" />
          </div>
          <p className="hint" style={{ marginTop: 14 }}>{stations.length ? `${stations.length} สถานี` : 'กำลังโหลดรายชื่อสถานี…'}</p>
        </section>
      )}

      {plant && station && (
        <>
          <div className="card">
            <div className="spread" style={{ flexWrap: 'wrap', gap: 12 }}>
              <div>
                <h3 style={{ marginBottom: 2 }}>{station.branch_name}</h3>
                <p className="hint" style={{ margin: 0 }}>
                  {station.plant_code}{station.district ? ` · ${station.district}` : ''}
                  {items[0] ? ` · สต็อกสถานี ณ ${items[0].snapshot_date}` : ''}
                  {items[0]?.depot_date ? ` · สต็อกคลัง ณ ${items[0].depot_date}` : ''}
                </p>
              </div>
              <div className="row so-legend">
                <span className="so-cls a">A</span><span className="hint" style={{ margin: 0 }}>ขายดี</span>
                <span className="so-cls b">B</span><span className="hint" style={{ margin: 0 }}>ปานกลาง</span>
                <span className="so-cls c">C</span><span className="hint" style={{ margin: 0 }}>ขายน้อย งดสั่ง</span>
              </div>
            </div>

            <div className="row" style={{ marginTop: 16, gap: 8 }}>
              {([['all', `ทั้งหมด ${items.length}`], ['A', `A ${count('A')}`], ['B', `B ${count('B')}`],
                ['C', `C ${count('C')}`], ['mine', `ที่กรอก ${picked.length}`]] as [Filter, string][])
                .map(([k, l]) => (
                  <button key={k} className={`btn ${filter === k ? '' : 'ghost'}`}
                    style={{ padding: '7px 16px' }} onClick={() => setFilter(k)}>{l}</button>
                ))}
              <input type="search" placeholder="ค้นหาสินค้า" value={q}
                onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 180 }} />
            </div>
          </div>

          <div className="tw so-table" style={{ maxHeight: 'none' }}>
            <table>
              <thead>
                <tr>
                  <th>สินค้า</th>
                  <th>คลาส</th>
                  <th className="num">คงเหลือ</th>
                  <th className="num">ขาย 30 วัน</th>
                  <th className="num">DOH ตอนนี้</th>
                  <th className="num">คลังมี</th>
                  <th className="num" style={{ width: 130 }}>สั่ง (ชิ้น)</th>
                  <th className="num">DOH หลังสั่ง</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((it) => {
                  const v = qty[it.mat_code] ?? 0
                  const after = v > 0 ? dohAfter(it, v) : null
                  const over = overDoh(it, v)
                  return (
                    <tr key={it.mat_code} className={`so-row ${clsKey(it.class_fix)}${v > 0 ? ' on' : ''}`}>
                      <td>
                        <div className="so-name">{it.item_name}</div>
                        <div className="hint" style={{ margin: 0 }}>
                          {it.mat_code}
                          {it.pending_qty > 0 && <span className="tag" style={{ marginLeft: 8 }}>สั่งไว้แล้ว {n0(it.pending_qty)}</span>}
                        </div>
                      </td>
                      <td><span className={`so-cls ${clsKey(it.class_fix)}`}>{cls(it.class_fix) || '—'}</span></td>
                      <td className="num">{n0(it.stock_pcs)}</td>
                      <td className="num">{n0(it.sales_30)}</td>
                      <td className="num">{it.doh === null ? <span className="hint" style={{ margin: 0 }}>ไม่มียอดขาย</span> : n1(it.doh)}</td>
                      <td className="num">
                        {it.depot_qty === null
                          ? <span className="hint" style={{ margin: 0 }}>—</span>
                          : it.depot_qty <= 0
                            ? <span className="tag alarm">หมด</span>
                            : <span className={v > it.depot_qty ? 'so-short' : undefined}>{n0(it.depot_qty)}</span>}
                      </td>
                      <td className="num">
                        <input className="so-qty" inputMode="numeric" aria-label={`จำนวนสั่ง ${it.item_name}`}
                          value={v || ''} placeholder="0" onChange={(e) => setLine(it.mat_code, e.target.value)} />
                      </td>
                      <td className="num">
                        {v > 0 ? (
                          <span className={`so-after${over ? ' over' : ''}`}>
                            {after === null ? 'ไม่มียอดขาย' : `${n1(after)} วัน`}
                          </span>
                        ) : '—'}
                      </td>
                    </tr>
                  )
                })}
                {shown.length === 0 && (
                  <tr><td colSpan={8} className="hint" style={{ textAlign: 'center', padding: 24 }}>ไม่มีสินค้าที่ตรง</td></tr>
                )}
              </tbody>
            </table>
          </div>

          {picked.length > 0 && (
            <div className="so-bar" role="region" aria-label="สรุปที่จะสั่ง">
              <div>
                <strong>{picked.length}</strong> รายการ · <strong>{n0(total)}</strong> ชิ้น
                {warnDoh.length > 0 && <span className="tag alarm" style={{ marginLeft: 8 }}>DOH เกิน {DOH_MAX} วัน {warnDoh.length}</span>}
                {warnC.length > 0 && <span className="tag alarm" style={{ marginLeft: 8 }}>Class C {warnC.length}</span>}
              </div>
              <button className="btn" disabled={busy} onClick={() => setStep('unit')}>สั่งสินค้า</button>
            </div>
          )}

          {picked.length > 0 && (
            <div className="card" style={{ marginTop: 14 }}>
              <h3>สถานีใกล้เคียงที่มีของเกิน</h3>
              <p className="hint">
                สถานีในอำเภอเดียวกันที่สินค้าตัวนั้นมี DOH เกิน {DOH_MAX} วัน — ไว้ประสานขอโอนกันเองได้ (ข้อมูลอย่างเดียว)
              </p>
              {picked.map((it) => {
                const list = nearBy.get(it.mat_code) ?? []
                return (
                  <details key={it.mat_code} className="so-near">
                    <summary>
                      <span>{it.item_name}</span>
                      <span className={`tag ${list.length ? 'ok' : ''}`}>
                        {list.length ? `${list.length} สถานี` : 'ไม่มี'}
                      </span>
                    </summary>
                    {list.length > 0 && (
                      <table>
                        <thead>
                          <tr><th>สถานี</th><th className="num">คงเหลือ</th><th className="num">ขาย/วัน</th>
                            <th className="num">DOH</th><th className="num">เกิน 40 วันประมาณ</th></tr>
                        </thead>
                        <tbody>
                          {list.map((n) => (
                            <tr key={n.plant_code}>
                              <td>{n.branch_name}</td>
                              <td className="num">{n0(n.stock_pcs)}</td>
                              <td className="num">{n1(n.spd)}</td>
                              <td className="num">{n.doh === null ? 'ไม่มียอดขาย' : n1(n.doh)}</td>
                              <td className="num"><strong>{n0(n.over_40)}</strong> ชิ้น</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </details>
                )
              })}
            </div>
          )}

          <div className="card">
            <label htmlFor="so-note"><strong>หมายเหตุ</strong> <span className="hint">(ไม่ใส่ก็ได้)</span></label>
            <textarea id="so-note" rows={2} maxLength={500} value={note}
              placeholder="เช่น ต้องการด่วนก่อนวันศุกร์" onChange={(e) => setNote(e.target.value)} />
            <div className="spread" style={{ alignItems: 'center', marginTop: 12, flexWrap: 'wrap', gap: 12 }}>
              <div>
                <strong>{picked.length}</strong> รายการ · <strong>{n0(total)}</strong> ชิ้น
                {warnDoh.length > 0 && <span className="tag alarm" style={{ marginLeft: 8 }}>DOH เกิน {DOH_MAX} วัน {warnDoh.length}</span>}
                {warnC.length > 0 && <span className="tag alarm" style={{ marginLeft: 8 }}>Class C {warnC.length}</span>}
              </div>
              <div className="row">
                {picked.length > 0 && <button className="btn ghost" onClick={() => setQty({})}>ล้าง</button>}
                <button className="btn" disabled={picked.length === 0 || busy} onClick={() => setStep('unit')}>
                  สั่งสินค้า
                </button>
              </div>
            </div>
          </div>

          <div className="card">
            <h3>ประวัติการสั่ง</h3>
            <p className="hint">90 วันล่าสุด · เปิด PO แล้วเกิน 7 วันจะเปลี่ยนเป็นจัดส่งเสร็จเอง</p>
            {hist.length === 0 ? <div className="note">ยังไม่เคยสั่ง</div> : (
              <div className="tw" style={{ maxHeight: '50vh' }}>
                <table>
                  <thead>
                    <tr><th>เลขที่</th><th>สั่งเมื่อ</th><th>รายการ</th><th>สถานะ</th><th>เลข PO</th></tr>
                  </thead>
                  <tbody>
                    {hist.map((h) => (
                      <tr key={h.id}>
                        <td className="num" style={{ textAlign: 'left' }}>#{h.id}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{when(h.created_at)}</td>
                        <td style={{ fontSize: 12.5 }}>
                          {(h.lines ?? []).map((l) => (
                            <div key={l.mat_code} className="so-hline">
                              <span style={l.cancelled && !l.shipped ? { textDecoration: 'line-through', color: 'var(--ink-3)' } : undefined}>
                                <span className={`so-cls sm ${clsKey(l.class_fix)}`}>{cls(l.class_fix) || '—'}</span> {l.item_name}
                              </span>
                              <span style={{ textAlign: 'right' }}>
                                {l.qty !== l.qty_req
                                  ? <><s className="hint">{n0(l.qty_req)}</s> → <strong>{n0(l.qty)}</strong></>
                                  : <strong>{n0(l.qty)}</strong>} ชิ้น
                                {(l.shipped ?? 0) > 0 && (l.shipped ?? 0) < l.qty && (
                                  <div className="hint" style={{ margin: 0 }}>
                                    ส่งแล้ว {n0(l.shipped)}{l.trips?.length ? ` (${l.trips.map((t) => `${dm(t.trip)}: ${n0(t.qty)}`).join(', ')})` : ''}
                                    {l.cancelled ? ' · ที่เหลือคลังตัดออก' : ` · เหลือ ${n0(l.qty - (l.shipped ?? 0))} รอรอบหน้า`}
                                  </div>
                                )}
                                {(l.trips?.length ?? 0) > 1 && (l.shipped ?? 0) >= l.qty && (
                                  <div className="hint" style={{ margin: 0 }}>
                                    แบ่งส่ง {l.trips!.map((t) => `${dm(t.trip)}: ${n0(t.qty)}`).join(', ')}
                                  </div>
                                )}
                                {l.cancelled && !l.shipped && <div style={{ color: 'var(--alarm)', fontSize: 12 }}>คลังตัดออก</div>}
                              </span>
                            </div>
                          ))}
                          {h.note && <div className="hint" style={{ margin: '4px 0 0' }}>หมายเหตุ: {h.note}</div>}
                          {h.cancel_reason && <div style={{ color: 'var(--alarm)', marginTop: 4 }}>เหตุผลที่ยกเลิก: {h.cancel_reason}</div>}
                        </td>
                        <td>
                          <span className={`tag ${STATUS_TONE[h.status] ?? ''}`}>{STATUS_TEXT[h.status] ?? h.status}</span>
                          {h.delivered_at && h.status === 'จัดส่งแล้ว' && (
                            <div className="hint" style={{ margin: '4px 0 0' }}>{when(h.delivered_at)}</div>
                          )}
                        </td>
                        <td>{h.po_no ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {step && (
        <div className="so-modal" role="dialog" aria-modal="true" aria-labelledby="so-modal-title"
          onClick={(e) => { if (e.target === e.currentTarget) setStep(null) }}>
          {step === 'unit' ? (
            <div className="so-dialog" key="unit">
              <h3 id="so-modal-title">ตรวจสอบก่อนสั่ง</h3>
              <div className="so-unit">
                <span className="so-unit-ic" aria-hidden="true">ชิ้น</span>
                <div>
                  <strong>สั่งเป็นจำนวน "ชิ้น" ไม่ใช่ลัง</strong>
                  <div>ตัวเลขที่กรอกคือจำนวนขวด / แกลลอน เช่น ต้องการ 1 ลัง (12 ขวด) ให้กรอก 12</div>
                </div>
              </div>
              <p style={{ margin: '0 0 10px' }}>
                {station?.branch_name} · {picked.length} รายการ รวม <strong>{n0(total)} ชิ้น</strong>
              </p>
              <div className="so-list">
                {picked.map((it) => (
                  <div key={it.mat_code} className="so-hline">
                    <span><span className={`so-cls sm ${clsKey(it.class_fix)}`}>{cls(it.class_fix) || '—'}</span> {it.item_name}</span>
                    <strong>{n0(qty[it.mat_code])} ชิ้น</strong>
                  </div>
                ))}
              </div>
              {note.trim() && <p className="hint" style={{ margin: '10px 0 0' }}>หมายเหตุ: {note.trim()}</p>}
              <div className="row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>
                <button className="btn ghost" onClick={() => setStep(null)}>กลับไปแก้</button>
                {warnDoh.length || warnC.length || warnDepot.length ? (
                  <button className="btn" onClick={() => setStep('warn')}>จำนวนถูกต้อง ไปต่อ</button>
                ) : (
                  <button className="btn" onClick={submit} disabled={busy}>{busy ? 'กำลังส่ง…' : 'จำนวนถูกต้อง ยืนยันสั่ง'}</button>
                )}
              </div>
            </div>
          ) : (
            <div className="so-dialog" key="warn">
              <h3 id="so-modal-title">โปรดอ่านก่อนยืนยัน</h3>
              {warnDoh.length > 0 && (
                <div className="so-warn">
                  <strong>มีการสั่งสินค้าเกิน {DOH_MAX} วัน</strong>
                  <div style={{ margin: '2px 0 6px' }}>อาจจะได้รับสินค้าไม่ตรงตามที่สั่ง</div>
                  {warnDoh.map((it) => {
                    const a = dohAfter(it, qty[it.mat_code])
                    return (
                      <div key={it.mat_code} className="so-hline">
                        <span>{it.item_name}</span>
                        <span>{n0(qty[it.mat_code])} ชิ้น · {a === null ? 'ไม่มียอดขาย' : `พอขาย ${n1(a)} วัน`}</span>
                      </div>
                    )
                  })}
                </div>
              )}
              {warnC.length > 0 && (
                <div className="so-warn">
                  <strong>มีการสั่งสินค้า Class C</strong>
                  <div style={{ margin: '2px 0 6px' }}>อาจจะไม่ได้ตามที่สั่ง หรืออาจจะโดนตัดสินค้าส่วนนั้นออก</div>
                  {warnC.map((it) => (
                    <div key={it.mat_code} className="so-hline">
                      <span><span className="so-cls sm c">C</span> {it.item_name}</span><span>{n0(qty[it.mat_code])} ชิ้น</span>
                    </div>
                  ))}
                </div>
              )}
              {warnDepot.length > 0 && (
                <div className="so-warn soft">
                  <strong>คลังมีไม่พอ อาจจะได้รับไม่ครบตามที่สั่ง</strong>
                  {warnDepot.map((it) => (
                    <div key={it.mat_code} className="so-hline">
                      <span>{it.item_name}</span>
                      <span>สั่ง {n0(qty[it.mat_code])} · คลังมี {n0(it.depot_qty)}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>
                <button className="btn ghost" onClick={() => setStep(null)}>กลับไปแก้</button>
                <button className="btn" onClick={submit} disabled={busy}>{busy ? 'กำลังส่ง…' : 'รับทราบ ยืนยันสั่ง'}</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

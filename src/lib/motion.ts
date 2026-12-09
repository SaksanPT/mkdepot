/**
 * ตัวเลขวิ่ง — ตัวเลขใหญ่ในการ์ดสรุป (.stat dd) นับขึ้นจาก 0 ถึงค่าจริง
 * ทุกครั้งที่การ์ดโผล่ขึ้นมา หรือค่าเปลี่ยน (เช่นกดคำนวณใหม่)
 *
 * ทำงานเองทั้งแอป ไม่ต้องแก้หน้าไหน — เรียก startMotion() ครั้งเดียวใน main.tsx
 * อยากให้ตัวเลขตรงไหนวิ่งด้วย ใส่ attribute data-count ที่ element นั้น
 * เครื่องที่ตั้งค่าลดการเคลื่อนไหวไว้ ตัวเลขจะขึ้นทันทีไม่วิ่ง
 */

const DURATION = 1100
const SELECTOR = '.stat dd, [data-count]'

/** ค่าที่เราเขียนลงไปล่าสุด — ใช้แยกว่าข้อความเปลี่ยนเพราะเราหรือเพราะ React */
const written = new WeakMap<Text, string>()
const running = new WeakMap<Text, number>()

const NUM = /^(\s*[^\d\s-]*)(-?[\d,]*\.?\d+)(.*)$/s

function animate(node: Text) {
  const target = node.nodeValue ?? ''
  const m = target.match(NUM)
  if (!m) return
  const [, pre, raw, post] = m
  const end = Number(raw.replace(/,/g, ''))
  if (!Number.isFinite(end) || end === 0) return

  const decimals = (raw.split('.')[1] ?? '').length
  const grouped = raw.includes(',')
  const fmt = (v: number) => grouped
    ? v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
    : v.toFixed(decimals)

  const prev = running.get(node)
  if (prev) cancelAnimationFrame(prev)

  const t0 = performance.now()
  const step = (now: number) => {
    // React เปลี่ยนค่าระหว่างวิ่ง → หยุด แล้วรอบใหม่จะเริ่มจากตัวสังเกตการณ์
    const mine = written.get(node)
    if (mine !== undefined && node.nodeValue !== mine && node.nodeValue !== target) return
    const k = Math.min(1, (now - t0) / DURATION)
    const eased = 1 - Math.pow(1 - k, 4)
    const text = k >= 1 ? target : pre + fmt(end * eased) + post
    written.set(node, text)
    node.nodeValue = text
    if (k < 1) running.set(node, requestAnimationFrame(step))
    else running.delete(node)
  }
  running.set(node, requestAnimationFrame(step))
}

function firstNumberText(el: Element): Text | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let n: Node | null
  while ((n = walker.nextNode())) {
    if (NUM.test(n.nodeValue ?? '')) return n as Text
  }
  return null
}

function scan(root: ParentNode) {
  root.querySelectorAll(SELECTOR).forEach((el) => {
    const t = firstNumberText(el)
    if (t && written.get(t) === undefined) animate(t)
  })
}

export function startMotion() {
  if (typeof window === 'undefined') return
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

  scan(document)
  const obs = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'characterData') {
        const t = m.target as Text
        if (written.get(t) === t.nodeValue) continue           // เราเขียนเอง
        if (t.parentElement?.closest(SELECTOR)) {
          written.delete(t)
          animate(t)
        }
      } else {
        m.addedNodes.forEach((n) => {
          if (n.nodeType === 1) {
            const el = n as Element
            if (el.matches(SELECTOR)) {
              const t = firstNumberText(el)
              if (t) animate(t)
            }
            scan(el)
          } else if (n.nodeType === 3 && n.parentElement?.closest(SELECTOR)) {
            animate(n as Text)
          }
        })
      }
    }
  })
  obs.observe(document.body, { childList: true, subtree: true, characterData: true })
}

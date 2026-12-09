import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { startMotion } from './lib/motion'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)

// ตัวเลขในการ์ดสรุปวิ่งจาก 0 ถึงค่าจริง
startMotion()

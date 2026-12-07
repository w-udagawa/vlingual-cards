import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { inject } from '@vercel/analytics'
import '@fontsource/space-grotesk/latin-300.css'
import './index.css'
import App from './App.tsx'
import { initGa4 } from './lib/ga4'

inject()
// GA4: 測定ID未設定なら何もしない。React の描画（= URL の query を整理する処理）より前に
// 呼ぶことで、YouTube 由来の utm_* を含む着地URLを page_view に載せる
initGa4()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

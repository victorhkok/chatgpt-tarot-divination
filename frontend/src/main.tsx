import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter, HashRouter } from 'react-router-dom'
import { Capacitor } from '@capacitor/core'
import App from './App.tsx'
import { initIosViewportSync } from './lib/iosViewport'
import './index.css'

initIosViewportSync()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {Capacitor.isNativePlatform() ? (
      <HashRouter>
        <App />
      </HashRouter>
    ) : (
      <BrowserRouter>
        <App />
      </BrowserRouter>
    )}
  </React.StrictMode>
)

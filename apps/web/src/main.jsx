// apps/web/src/main.jsx
//
// Vite entry. CSS import order is load-bearing and matches what the CRA
// entry did: theme.css defines the custom properties, index.css sets
// element defaults against them, App.css layers the shared primitives
// (.card, .btn, .heading-*). Reordering these changes which rule wins.

import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-sans/latin-700.css';

import './theme.css';
import './index.css';
import './App.css';
import App from './App.jsx';

const preferredTheme = localStorage.getItem('theme') ?? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = preferredTheme === 'dark' ? 'dark' : 'light';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

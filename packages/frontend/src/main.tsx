import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

// /about is the public web-page view of the resume (no login, embeddable).
// It is lazy-loaded so the editor bundle does not carry it.
const AboutPage = lazy(() => import('./about/AboutPage'));
const isAbout = /^\/about\/?$/.test(window.location.pathname);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isAbout ? (
      <Suspense fallback={null}>
        <AboutPage />
      </Suspense>
    ) : (
      <App />
    )}
  </React.StrictMode>
);

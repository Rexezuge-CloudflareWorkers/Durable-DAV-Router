import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { twMerge } from 'tailwind-merge';
import { configureClassMerge } from '@rexezuge/web';
import './i18n';
import SpaApp from './SpaApp';
import './globals.css';

// The kit's classes merge with `tailwind-merge` semantics, so a colour passed in `className` replaces the variant's.
configureClassMerge(twMerge);

ReactDOM.createRoot(document.querySelector('#root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <SpaApp />
    </BrowserRouter>
  </React.StrictMode>,
);

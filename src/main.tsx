import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App.tsx';
import { HubApp } from './apps/HubApp.tsx';
import { PassengerApp } from './apps/PassengerApp.tsx';
import { CounterApp } from './apps/CounterApp.tsx';
import { StaffApp } from './apps/StaffApp.tsx';

function RootRouter() {
  const [pathname, setPathname] = useState(() => window.location.pathname || '/');

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((nextPath: string) => {
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setPathname(nextPath);
    window.scrollTo({ top: 0 });
  }, []);

  if (pathname.startsWith('/passenger')) return <PassengerApp onNavigate={navigate} />;
  if (pathname.startsWith('/counter')) return <CounterApp onNavigate={navigate} />;
  if (pathname.startsWith('/staff')) return <StaffApp onNavigate={navigate} />;
  if (pathname.startsWith('/admin')) return <App />;
  return <HubApp onNavigate={navigate} />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootRouter />
  </StrictMode>,
);

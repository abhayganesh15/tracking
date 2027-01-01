import React from 'react';
import { ArrowRight, Bus, Camera, Printer, ShieldCheck, Smartphone, UserCheck } from 'lucide-react';

interface HubAppProps {
  onNavigate: (path: string) => void;
}

export function HubApp({ onNavigate }: HubAppProps) {
  const apps = [
    {
      path: '/passenger',
      title: 'Passenger App',
      subtitle: 'Smartphone Self-Service · Route 378',
      description:
        'Book tickets with a unique random code (no QR codes or digital signatures), capture a verification photo, track live Route 378 buses on OpenStreetMap, and monitor 24-hour validity.',
      icon: Smartphone,
      cta: 'Open Passenger App',
    },
    {
      path: '/counter',
      title: 'Physical Booking Counter',
      subtitle: 'For Passengers Without Smartphones',
      description:
        'Counter operator mode to select stops, capture a booking photo, generate a unique ticket code saved to PostgreSQL, and print a clean paper ticket.',
      icon: Printer,
      cta: 'Open Counter Mode',
    },
    {
      path: '/staff',
      title: 'Bus Staff App',
      subtitle: 'Conductors · Drivers · Inspectors',
      description:
        'Receive codes via simulated ESP32 BLE/Wi-Fi or manual entry, run live face verification against booking embeddings, track Route 378 GPS, work offline with sync queue, and confirm exits.',
      icon: UserCheck,
      cta: 'Open Bus Staff App',
    },
    {
      path: '/admin',
      title: 'CCTV & Reconciliation Console',
      subtitle: 'Existing Smart Bus AI Operations',
      description:
        'Front and rear door person detection, SORT tracking, ETM cash/UPI reconciliation, discrepancy alerts, authorized evidence capture, and role-based audit logs.',
      icon: Camera,
      cta: 'Open Admin Console',
    },
  ];

  return (
    <div className="min-h-screen bg-[#F4F6F8] text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#0F3D5E] text-white">
              <Bus className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold leading-tight text-slate-900">
                Smart Bus Ticketing &amp; Monitoring System
              </h1>
              <p className="text-xs text-slate-500">
                BMTC Route 378 · Unique Code Ticketing · Onboard Face Verification · Shared PostgreSQL Backend
              </p>
            </div>
          </div>
          <span className="hidden rounded border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] font-semibold text-slate-600 sm:inline-block">
            NO QR · NO SIGNATURES
          </span>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-5 py-10">
        <div className="mb-8 max-w-2xl">
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Select an Application</h2>
          <p className="mt-2 text-sm text-slate-600">
            Two dedicated applications — Passenger App (plus Counter printing for non-smartphone riders) and Bus Staff
            App — connected to one central backend, alongside the existing Smart Bus AI CCTV console.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {apps.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.path}
                type="button"
                onClick={() => onNavigate(item.path)}
                className="group flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-6 text-left shadow-sm transition hover:border-[#0F3D5E] hover:shadow-md"
              >
                <div>
                  <div className="mb-4 flex items-center justify-between">
                    <div className="flex h-10 w-10 items-center justify-center rounded-md bg-slate-100 text-[#0F3D5E] transition group-hover:bg-[#0F3D5E] group-hover:text-white">
                      <Icon className="h-5 w-5" />
                    </div>
                    <span className="font-mono text-[11px] text-slate-400">{item.path}</span>
                  </div>
                  <h3 className="text-base font-bold text-slate-900">{item.title}</h3>
                  <p className="mt-0.5 text-xs font-medium text-[#0F3D5E]">{item.subtitle}</p>
                  <p className="mt-2.5 text-xs leading-relaxed text-slate-600">{item.description}</p>
                </div>

                <div className="mt-5 inline-flex items-center gap-1.5 text-xs font-semibold text-[#0F3D5E]">
                  {item.cta}
                  <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                </div>
              </button>
            );
          })}
        </div>

        <div className="mt-8 flex items-start gap-3 rounded-lg border border-slate-200 bg-white p-4 text-xs text-slate-600">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#0F3D5E]" />
          <p>
            <strong>Honest System Note:</strong> Live in this workspace: ticketing, flexible-route auto-boarding with
            local 128-d face embeddings (<code className="font-mono text-[11px]">@vladmandic/face-api</code>), TypeScript
            ByteTrack tracking, separate RGB liveness heuristics, PostgreSQL exact cosine vector search, Route 378
            tracking (Leaflet + OSM), and simulated ESP32 LED/buzzer commands. Production Python service code
            (InsightFace/ArcFace 512-d, Silent-Face-Anti-Spoofing MiniFASNet wrapper, Ultralytics YOLO + ByteTrack,
            Qdrant HNSW) is provided in <code className="font-mono text-[11px]">python-ai-service/</code> and{' '}
            <code className="font-mono text-[11px]">docker-compose.yml</code>; Arduino ESP32 firmware is in{' '}
            <code className="font-mono text-[11px]">esp32/</code>.
          </p>
        </div>
      </main>
    </div>
  );
}

// Printable QR labels, one per drum.
//
// These go on machines in a damp, high-traffic room and are the only way a
// resident can pay, so the design is driven by failure modes as much as looks:
//
//   * Error correction level H (~30% recoverable) so a scuffed, splashed or
//     part-peeled label still scans.
//   * SVG, not canvas - prints at the printer's native resolution.
//   * The machine code is printed large in human-readable text. If the QR is
//     destroyed, staff can identify the machine and a resident can type the URL.
//   * A visible quiet zone; phones fail to decode codes printed edge-to-edge.
//   * Fixed physical sizing in inches, so what you measure is what you get.
//   * Colour is decorative only - everything stays legible printed in mono.
import { useEffect, useMemo, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Loader2, Printer, QrCode } from 'lucide-react';
import { laundryApi } from '../lib/laundryApi';

interface Label {
  qr_code: string;
  url: string;
  machine: string;
  machine_name?: string;
  pocket_type: string;
  label?: string;
  price: number;
  location?: string;
  property?: string;
  cycle_minutes?: number;
  shared_coin_input?: boolean;
}

/** Physical sizes. QR stays >= ~1.15in so it scans at arm's length. */
// Heights allow for the welcome photo strip; with it switched off the footer
// simply sits lower (it is pinned with margin-top:auto).
const SIZES = {
  small: { name: 'Small — 2.5 × 4.2 in', w: 2.5, h: 4.2, qr: 1.15 },
  medium: { name: 'Medium — 3 × 5 in', w: 3, h: 5, qr: 1.5 },
  large: { name: 'Large — 4 × 6.5 in', w: 4, h: 6.5, qr: 2.1 },
};

type SizeKey = keyof typeof SIZES;

const BRAND = '#0c4a6e';
const ACCENT = '#0ea5e9';
// Approximated from the three panels of the Sabin CDC logo
// (HOME / HEART / HERITAGE), used as a brand rule on the label.
const SABIN_GREEN = '#76bc21';
const SABIN_ORANGE = '#e8821a';
const SABIN_PURPLE = '#b343c9';

export default function LaundryLabels() {
  const [labels, setLabels] = useState<Label[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState<SizeKey>('medium');
  const [copies, setCopies] = useState(1);
  const [filter, setFilter] = useState('');
  const [showPrice, setShowPrice] = useState(true);
  const [showLogo, setShowLogo] = useState(true);
  const [showPhoto, setShowPhoto] = useState(true);
  const [orgName, setOrgName] = useState('Sabin Community Development');
  const [helpText, setHelpText] = useState('Problem with this machine? Contact the property office.');

  useEffect(() => {
    laundryApi
      .getQrLabels()
      .then((data) => setLabels(data as unknown as Label[]))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load labels'))
      .finally(() => setLoading(false));
  }, []);

  const visible = useMemo(() => {
    const needle = filter.trim().toUpperCase();
    const matched = needle
      ? labels.filter(
          (l) => l.qr_code.toUpperCase().includes(needle) || l.machine.toUpperCase().includes(needle)
        )
      : labels;
    // Duplicate for spares - labels get damaged and replaced.
    return matched.flatMap((label) => Array.from({ length: copies }, () => label));
  }, [labels, filter, copies]);

  const spec = SIZES[size];

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin mr-2" />
        Loading labels...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <style>{`
        @media print {
          @page { margin: 0.35in; }
          body * { visibility: hidden; }
          #label-sheet, #label-sheet * { visibility: visible; }
          #label-sheet { position: absolute; left: 0; top: 0; width: 100%; }
          .label-card {
            break-inside: avoid;
            page-break-inside: avoid;
            box-shadow: none !important;
          }
          /* Force backgrounds to print; most browsers strip them by default. */
          .label-card, .label-card * {
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
        }
      `}</style>

      <div className="no-print space-y-4">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
          <div>
            <h1 className="text-3xl font-bold text-foreground">QR Labels</h1>
            <p className="text-sm text-muted-foreground mt-1">
              One label per drum. Print on waterproof label stock and fix to the machine fascia.
            </p>
          </div>
          <button
            onClick={() => window.print()}
            disabled={visible.length === 0}
            className="inline-flex items-center px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40"
          >
            <Printer className="h-4 w-4 mr-2" />
            Print {visible.length} label{visible.length === 1 ? '' : 's'}
          </button>
        </div>

        {error && (
          <div className="bg-destructive/10 border border-destructive/30 rounded-lg p-3 text-sm text-destructive">
            {error}
          </div>
        )}

        <div className="bg-card border border-border rounded-xl p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <label className="text-xs text-muted-foreground">
              Label size
              <select
                value={size}
                onChange={(e) => setSize(e.target.value as SizeKey)}
                className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
              >
                {Object.entries(SIZES).map(([key, value]) => (
                  <option key={key} value={key}>
                    {value.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="text-xs text-muted-foreground">
              Copies of each
              <input
                type="number"
                min={1}
                max={10}
                value={copies}
                onChange={(e) => setCopies(Math.max(1, Math.min(10, Number(e.target.value))))}
                className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
              />
            </label>

            <label className="text-xs text-muted-foreground">
              Filter
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="SABIN-001"
                className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm font-mono"
              />
            </label>

            <label className="text-xs text-muted-foreground">
              Organisation name
              <input
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
              />
            </label>
          </div>

          <label className="text-xs text-muted-foreground block">
            Help line (printed at the bottom of every label)
            <input
              value={helpText}
              onChange={(e) => setHelpText(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
            />
          </label>

          <div className="flex flex-wrap gap-4 pt-1">
            <label className="text-xs text-muted-foreground flex items-center gap-2">
              <input
                type="checkbox"
                checked={showPrice}
                onChange={(e) => setShowPrice(e.target.checked)}
                className="h-4 w-4"
              />
              Print the price
            </label>
            <label className="text-xs text-muted-foreground flex items-center gap-2">
              <input
                type="checkbox"
                checked={showLogo}
                onChange={(e) => setShowLogo(e.target.checked)}
                className="h-4 w-4"
              />
              Print the Sabin logo
            </label>
            <label className="text-xs text-muted-foreground flex items-center gap-2">
              <input
                type="checkbox"
                checked={showPhoto}
                onChange={(e) => setShowPhoto(e.target.checked)}
                className="h-4 w-4"
              />
              Print the welcome photo
            </label>
          </div>
        </div>

        {showPrice && (
          <p className="text-xs text-warning">
            Prices are printed on the label. If pricing changes you must reprint — the app always
            shows the live price on scan, so leaving this off makes labels permanent.
          </p>
        )}

        {labels.length === 0 && !error && (
          <div className="bg-card border border-border rounded-xl p-8 text-center">
            <QrCode className="h-8 w-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-foreground font-medium">No QR codes yet</p>
            <p className="text-sm text-muted-foreground mt-1">
              Provision a location first (Laundry → Add location).
            </p>
          </div>
        )}
      </div>

      {/* Labels are sized in inches so the print output is exact, which means
          they cannot shrink to fit a narrow screen. Scroll the preview rather
          than letting a 4in card push the whole page sideways. The wrapper is
          removed from the print layout by the @media print rules above. */}
      <div className="overflow-x-auto -mx-1 px-1">
        <div id="label-sheet" className="flex flex-wrap" style={{ gap: '0.2in' }}>
        {visible.map((label, index) => (
          <LabelCard
            key={`${label.qr_code}-${index}`}
            label={label}
            spec={spec}
            showPrice={showPrice}
            showLogo={showLogo}
            showPhoto={showPhoto}
            orgName={orgName}
            helpText={helpText}
          />
          ))}
        </div>
      </div>
    </div>
  );
}

function LabelCard({
  label,
  spec,
  showPrice,
  showLogo,
  showPhoto,
  orgName,
  helpText,
}: {
  label: Label;
  spec: { w: number; h: number; qr: number };
  showPrice: boolean;
  showLogo: boolean;
  showPhoto: boolean;
  orgName: string;
  helpText: string;
}) {
  const isWasher = label.pocket_type === 'washer';
  // Strip the trailing -W/-D so the number reads as the machine, not the drum.
  const machineNumber = label.qr_code.replace(/-[WD]$/, '').split('-').slice(1).join('-');

  const scale = spec.w / 3; // typography scales with the physical label
  const pt = (size: number) => `${(size * scale).toFixed(2)}pt`;

  return (
    <div
      className="label-card"
      style={{
        width: `${spec.w}in`,
        height: `${spec.h}in`,
        boxSizing: 'border-box',
        background: '#ffffff',
        border: `1px solid #cbd5e1`,
        borderRadius: '0.1in',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
      }}
    >
      {/* Brand header.
          The logo is a 6.4:1 banner on a white background (JPG, no alpha), so
          it gets its own full-width white band at natural aspect ratio rather
          than being cropped into a badge on the navy bar. */}
      {showLogo && (
        <div
          style={{
            background: '#ffffff',
            padding: `${0.08 * scale}in ${0.1 * scale}in ${0.06 * scale}in`,
          }}
        >
          <img
            src="/sabin-cdc-logo.jpg"
            alt={orgName}
            style={{ width: '100%', height: 'auto', display: 'block' }}
          />
        </div>
      )}

      {/* HOME / HEART / HERITAGE colour rule, echoing the logo panels. */}
      <div style={{ display: 'flex', height: `${0.035 * scale}in` }}>
        <div style={{ flex: 1, background: SABIN_GREEN }} />
        <div style={{ flex: 1, background: SABIN_ORANGE }} />
        <div style={{ flex: 1, background: SABIN_PURPLE }} />
      </div>

      <div
        style={{
          background: BRAND,
          color: '#ffffff',
          padding: `${0.05 * scale}in ${0.1 * scale}in`,
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: `${0.06 * scale}in`,
        }}
      >
        <span style={{ fontSize: pt(8.5), fontWeight: 800, letterSpacing: '0.06em' }}>
          SMART LAUNDRY
        </span>
        {!showLogo && (
          <span style={{ fontSize: pt(6), opacity: 0.9, minWidth: 0 }}>{orgName}</span>
        )}
      </div>

      {/* Welcome strip.
          object-position pushes the crop to the right of the frame so only the
          subject and basket appear. The left of the original photo contains a
          third-party payment QR sticker, which must never be printed beside
          ours - a camera could lock onto the wrong code. */}
      {showPhoto && (
        <div
          style={{
            position: 'relative',
            height: `${0.62 * scale}in`,
            overflow: 'hidden',
            borderBottom: '1px solid #e2e8f0',
          }}
        >
          <img
            src="/laundry-hero.jpg"
            alt=""
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              objectPosition: '82% 30%',
              display: 'block',
            }}
          />
          <div
            style={{
              position: 'absolute',
              inset: 0,
              background: 'linear-gradient(90deg, rgba(12,74,110,0.92) 0%, rgba(12,74,110,0.72) 42%, rgba(12,74,110,0) 72%)',
              display: 'flex',
              alignItems: 'center',
              padding: `0 ${0.1 * scale}in`,
            }}
          >
            <div style={{ color: '#fff', lineHeight: 1.2, maxWidth: '68%' }}>
              <div style={{ fontSize: pt(9.5), fontWeight: 800 }}>Wash &amp; dry with your phone</div>
              <div style={{ fontSize: pt(6.4), opacity: 0.92 }}>No coins. No app to download.</div>
            </div>
          </div>
        </div>
      )}

      {/* Machine identity */}
      <div
        style={{
          padding: `${0.08 * scale}in ${0.1 * scale}in ${0.04 * scale}in`,
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: `${0.05 * scale}in`,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              fontSize: pt(15),
              fontWeight: 800,
              color: '#0f172a',
              lineHeight: 1,
              letterSpacing: '-0.01em',
            }}
          >
            {isWasher ? 'WASHER' : 'DRYER'}
          </div>
          <div style={{ fontSize: pt(9), fontWeight: 700, color: ACCENT, lineHeight: 1.3 }}>
            No. {machineNumber}
          </div>
        </div>

        {showPrice && (
          <div
            style={{
              background: ACCENT,
              color: '#fff',
              borderRadius: '999px',
              padding: `${0.03 * scale}in ${0.09 * scale}in`,
              fontSize: pt(11),
              fontWeight: 800,
              whiteSpace: 'nowrap',
            }}
          >
            ${label.price.toFixed(2)}
          </div>
        )}
      </div>

      {/* QR with quiet zone */}
      <div style={{ display: 'flex', justifyContent: 'center', padding: `${0.02 * scale}in` }}>
        <div
          style={{
            background: '#fff',
            border: `1px solid #e2e8f0`,
            borderRadius: '0.06in',
            padding: `${0.05 * scale}in`,
          }}
        >
          <QRCodeSVG
            value={label.url}
            size={Math.round(spec.qr * 96)}
            level="H"
            marginSize={2}
            bgColor="#ffffff"
            fgColor="#000000"
          />
        </div>
      </div>

      {/* Instructions */}
      <div
        style={{
          padding: `${0.04 * scale}in ${0.1 * scale}in`,
          display: 'flex',
          justifyContent: 'space-between',
          gap: `${0.04 * scale}in`,
        }}
      >
        {[
          { n: 1, text: 'Scan with\nyour phone' },
          { n: 2, text: 'Pay on the\nwebpage' },
          {
            n: 3,
            text: label.shared_coin_input
              ? `Select ${isWasher ? 'WASHER' : 'DRYER'}\n& press start`
              : 'Press start\non the machine',
          },
        ].map((step) => (
          <div key={step.n} style={{ flex: 1, textAlign: 'center' }}>
            <div
              style={{
                width: `${0.17 * scale}in`,
                height: `${0.17 * scale}in`,
                borderRadius: '999px',
                background: BRAND,
                color: '#fff',
                fontSize: pt(7.5),
                fontWeight: 800,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                margin: '0 auto',
              }}
            >
              {step.n}
            </div>
            <div
              style={{
                fontSize: pt(6.2),
                color: '#334155',
                lineHeight: 1.25,
                marginTop: `${0.02 * scale}in`,
                whiteSpace: 'pre-line',
                fontWeight: 600,
              }}
            >
              {step.text}
            </div>
          </div>
        ))}
      </div>

      {/* Footer: machine code is the fallback when the QR is unreadable */}
      <div
        style={{
          marginTop: 'auto',
          borderTop: `1px solid #e2e8f0`,
          background: '#f8fafc',
          padding: `${0.045 * scale}in ${0.1 * scale}in`,
          lineHeight: 1.25,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.05in' }}>
          <span
            style={{
              fontSize: pt(7.5),
              fontWeight: 800,
              color: '#0f172a',
              fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
            }}
          >
            {label.qr_code}
          </span>
          {label.cycle_minutes ? (
            <span style={{ fontSize: pt(6.2), color: '#64748b', whiteSpace: 'nowrap' }}>
              ~{label.cycle_minutes} min
            </span>
          ) : null}
        </div>
        <div style={{ fontSize: pt(5.2), color: '#94a3b8', wordBreak: 'break-all' }}>
          Or visit {label.url.replace(/^https?:\/\//, '')}
        </div>
        {helpText && (
          <div style={{ fontSize: pt(5.2), color: '#94a3b8', marginTop: '1px' }}>{helpText}</div>
        )}
        {showLogo && (
          <div style={{ fontSize: pt(5), color: '#94a3b8', marginTop: '1px' }}>
            A service of {orgName}
          </div>
        )}
      </div>
    </div>
  );
}

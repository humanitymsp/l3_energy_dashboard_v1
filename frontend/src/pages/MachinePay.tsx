// Customer-facing page reached by scanning the QR label on a machine.
//
// Deliberately standalone: no admin navigation, no login, mobile-first. The
// only thing it can do is show one machine and pay that machine's configured
// price.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Clock, Loader2, Droplet } from 'lucide-react';
import { PayResult, PublicMachine, laundryApi } from '../lib/laundryApi';

/** Stable per-tab key so a double-tap or refresh can't pay twice. */
function useIdempotencyKey(qrCode: string): string {
  const ref = useRef<string>('');
  if (!ref.current) {
    const storageKey = `laundry-pay-key:${qrCode}`;
    const existing = sessionStorage.getItem(storageKey);
    if (existing) {
      ref.current = existing;
    } else {
      ref.current = `web-${qrCode}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem(storageKey, ref.current);
    }
  }
  return ref.current;
}

export default function MachinePay() {
  const { qrCode = '' } = useParams();
  const idempotencyKey = useIdempotencyKey(qrCode);

  const [machine, setMachine] = useState<PublicMachine | null>(null);
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(false);
  const [result, setResult] = useState<PayResult | null>(null);
  const [vendStatus, setVendStatus] = useState<{ message: string; cycle_started: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setMachine(await laundryApi.getPublicMachine(qrCode));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not find that machine');
    } finally {
      setLoading(false);
    }
  }, [qrCode]);

  useEffect(() => {
    load();
  }, [load]);

  // Follow the vend through to an actual cycle start.
  useEffect(() => {
    const commandId = result?.vend?.command_id;
    if (!commandId) {
      return;
    }

    let cancelled = false;
    const poll = async () => {
      try {
        const status = await laundryApi.getVendStatus(commandId);
        if (!cancelled) {
          setVendStatus(status);
        }
      } catch {
        /* transient; keep polling */
      }
    };

    poll();
    const timer = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [result]);

  async function handlePay(simulate?: string) {
    setPaying(true);
    setError(null);
    try {
      const payResult = await laundryApi.pay(qrCode, {
        idempotency_key: idempotencyKey,
        simulate,
      });
      setResult(payResult);
      if (payResult.error) {
        setError(payResult.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Payment failed');
    } finally {
      setPaying(false);
    }
  }

  if (loading) {
    return (
      <Shell>
        <div className="flex items-center justify-center py-16 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin mr-2" />
          Loading machine...
        </div>
      </Shell>
    );
  }

  if (!machine) {
    return (
      <Shell>
        <div className="text-center py-12">
          <AlertTriangle className="h-10 w-10 text-destructive mx-auto mb-3" />
          <h1 className="text-lg font-semibold text-foreground">Machine not found</h1>
          <p className="text-sm text-muted-foreground mt-1">
            We couldn't find a machine for code <span className="font-mono">{qrCode}</span>.
          </p>
          {error && <p className="text-xs text-muted-foreground mt-3">{error}</p>}
        </div>
      </Shell>
    );
  }

  const paid = !!result?.vend;

  return (
    <Shell>
      <div className="text-center mb-6">
        <Droplet className="h-12 w-12 text-primary mx-auto mb-3" />
        <h1 className="text-2xl font-bold text-foreground">{machine.display_name}</h1>
        <p className="text-sm text-muted-foreground mt-1">
          {machine.location} · {machine.property_name}
        </p>
        <p className="text-xs text-muted-foreground font-mono mt-1">{machine.qr_code}</p>
      </div>

      {!paid && (
        <div className="bg-card border border-border rounded-2xl p-6">
          <div className="flex items-baseline justify-between mb-4">
            <span className="text-sm text-muted-foreground capitalize">{machine.pocket_type} cycle</span>
            <span className="text-3xl font-bold text-foreground">${machine.price.toFixed(2)}</span>
          </div>

          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-4">
            <Clock className="h-3.5 w-3.5" />
            About {machine.expected_cycle_minutes} minutes
          </div>

          {!machine.available ? (
            <div className="bg-muted rounded-xl p-4 text-center">
              <AlertTriangle className="h-5 w-5 text-warning mx-auto mb-2" />
              <p className="text-sm font-medium text-foreground">{machine.status_message}</p>
              <button
                onClick={load}
                className="mt-3 text-xs text-primary hover:underline"
              >
                Check again
              </button>
            </div>
          ) : (
            <>
              {machine.shared_coin_input && (
                <div className="bg-warning/10 border border-warning/30 rounded-xl p-3 mb-4">
                  <p className="text-xs text-foreground">
                    This washer and dryer share one payment slot. After paying, select the{' '}
                    <strong>{machine.pocket_type}</strong> at the machine and start it.
                  </p>
                </div>
              )}

              <button
                onClick={() => handlePay()}
                disabled={paying}
                className="w-full py-4 rounded-xl bg-primary text-primary-foreground font-semibold text-lg hover:opacity-90 disabled:opacity-50 touch-manipulation"
              >
                {paying ? 'Processing...' : `Pay $${machine.price.toFixed(2)}`}
              </button>

              <p className="text-[11px] text-muted-foreground text-center mt-3">
                Test mode — no real payment is taken.
              </p>
              <button
                onClick={() => handlePay('decline')}
                disabled={paying}
                className="w-full mt-2 py-2 text-xs text-muted-foreground hover:text-foreground"
              >
                Simulate a declined card
              </button>
            </>
          )}
        </div>
      )}

      {error && !paid && (
        <div className="mt-4 bg-destructive/10 border border-destructive/30 rounded-xl p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {paid && (
        <div className="bg-card border border-border rounded-2xl p-6 text-center">
          <CheckCircle2 className="h-12 w-12 text-success mx-auto mb-3" />
          <h2 className="text-lg font-semibold text-foreground">Payment approved</h2>
          <p className="text-sm text-muted-foreground mt-2">{result?.instructions}</p>

          <div className="mt-5 pt-5 border-t border-border">
            <div className="flex items-center justify-center gap-2 text-sm">
              {vendStatus?.cycle_started ? (
                <CheckCircle2 className="h-4 w-4 text-success" />
              ) : (
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
              )}
              <span className={vendStatus?.cycle_started ? 'text-success' : 'text-muted-foreground'}>
                {vendStatus?.message || 'Sending credit to the machine...'}
              </span>
            </div>
          </div>

          <p className="text-xs text-muted-foreground mt-4">
            ${result?.payment.amount.toFixed(2)} · ref{' '}
            <span className="font-mono">{result?.payment.id.slice(0, 8)}</span>
          </p>
        </div>
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-background px-4 py-8">
      <div className="max-w-md mx-auto">
        <div className="flex items-center justify-center gap-2 mb-8">
          <img src="/l3-logo.png" alt="" className="h-7 w-7" />
          <span className="text-sm font-semibold text-muted-foreground">Sabin Smart Laundry</span>
        </div>
        {children}
      </div>
    </div>
  );
}

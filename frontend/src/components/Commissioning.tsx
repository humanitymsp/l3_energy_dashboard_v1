// Commissioning checklist for a property.
//
// Provisioning spans weeks, not one sitting. This survives the browser being
// closed and can be handed to a colleague mid-way.
//
// Derived steps tick themselves from observed state and CANNOT be ticked by
// hand. A checklist whose items can be marked done without the underlying
// thing being true is worse than no checklist, because people trust it.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Check, ChevronRight, Loader2, Lock } from 'lucide-react';
import { CommissioningStatus, commissioningApi } from '../lib/laundryApi';

export default function Commissioning({ propertyExternalId }: { propertyExternalId: string }) {
  const [status, setStatus] = useState<CommissioningStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await commissioningApi.get(propertyExternalId);
      setStatus(result.status);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load commissioning status');
    }
  }, [propertyExternalId]);

  useEffect(() => {
    load();
  }, [load]);

  async function toggle(stepKey: string, completed: boolean) {
    setBusy(stepKey);
    try {
      await commissioningApi.setStep(propertyExternalId, stepKey, completed);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update');
    } finally {
      setBusy(null);
    }
  }

  if (error) {
    return (
      <div className="border border-red-500/30 bg-red-500/5 rounded px-3 py-2 text-xs text-red-500">
        {error}
      </div>
    );
  }

  if (!status) {
    return (
      <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading
      </div>
    );
  }

  const percent = Math.round((status.complete / status.total) * 100);

  return (
    <section className="border border-border rounded-md bg-card">
      <header className="px-4 py-3 border-b border-border">
        <div className="flex items-baseline justify-between gap-3 mb-2">
          <div className="min-w-0">
            <h2 className="text-[13px] font-semibold text-foreground">Commissioning</h2>
            <p className="text-[11px] text-muted-foreground truncate">
              Next: <span className="text-foreground">{status.nextAction}</span>
            </p>
          </div>
          <span className="text-xs font-mono text-muted-foreground whitespace-nowrap">
            {status.complete}/{status.total}
          </span>
        </div>
        <div className="h-1.5 rounded-full bg-muted overflow-hidden">
          <div
            className={`h-full transition-all ${percent === 100 ? 'bg-emerald-500' : 'bg-primary'}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      </header>

      <ol className="divide-y divide-border/50">
        {status.steps.map((step) => {
          const manual = step.kind === 'manual';
          return (
            <li key={step.key} className="px-4 py-2.5 flex items-start gap-3">
              {/* Derived steps show a padlock rather than a checkbox: the
                  affordance should match what you can actually do. */}
              {manual ? (
                <button
                  onClick={() => toggle(step.key, !step.complete)}
                  disabled={busy === step.key}
                  title={step.complete ? 'Mark as not done' : 'Mark as done'}
                  className={`mt-0.5 h-4 w-4 rounded border flex-shrink-0 flex items-center justify-center transition-colors ${
                    step.complete
                      ? 'bg-emerald-500 border-emerald-500 text-white'
                      : 'border-border hover:border-primary'
                  }`}
                >
                  {busy === step.key ? (
                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  ) : step.complete ? (
                    <Check className="h-3 w-3" />
                  ) : null}
                </button>
              ) : (
                <span
                  title="Determined automatically by the system"
                  className={`mt-0.5 h-4 w-4 rounded flex-shrink-0 flex items-center justify-center ${
                    step.complete ? 'bg-emerald-500 text-white' : 'bg-muted text-muted-foreground'
                  }`}
                >
                  {step.complete ? <Check className="h-3 w-3" /> : <Lock className="h-2.5 w-2.5" />}
                </span>
              )}

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className={`text-xs ${
                      step.complete ? 'text-muted-foreground line-through' : 'text-foreground'
                    }`}
                  >
                    {step.title}
                  </span>
                  {step.progress && (
                    <span className="text-[10px] font-mono text-muted-foreground">
                      {step.progress}
                    </span>
                  )}
                  {step.blocking && !step.complete && (
                    <span className="text-[9px] uppercase tracking-wide px-1 py-0.5 rounded bg-amber-500/10 text-amber-500">
                      blocks go-live
                    </span>
                  )}
                </div>

                {!step.complete && (
                  <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                    {step.detail}
                  </p>
                )}

                {step.complete && step.completedBy && (
                  <p className="text-[10px] text-muted-foreground mt-0.5">
                    {step.completedBy}
                    {step.completedAt && ` · ${new Date(step.completedAt).toLocaleDateString()}`}
                  </p>
                )}
              </div>

              {step.action && !step.complete && (
                <Link
                  to={step.action.to}
                  className="text-[11px] text-primary hover:underline whitespace-nowrap inline-flex items-center gap-0.5 flex-shrink-0 mt-0.5"
                >
                  {step.action.label}
                  <ChevronRight className="h-3 w-3" />
                </Link>
              )}
            </li>
          );
        })}
      </ol>

      <footer className="px-4 py-2 border-t border-border flex items-start gap-2">
        <AlertTriangle className="h-3 w-3 text-muted-foreground mt-0.5 flex-shrink-0" />
        <p className="text-[10px] text-muted-foreground">
          Padlocked steps are observed by the system and cannot be ticked by hand — they become
          complete when the condition is actually true.
        </p>
      </footer>
    </section>
  );
}

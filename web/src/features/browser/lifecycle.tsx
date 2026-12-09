import { BrowserStateFeed, observeBrowserState } from './state-feed';
import { useEffect, useMemo, useRef, useState } from "react";
import { apiFetchJson } from "@/lib/transport";

type Resource = { browser_id: string; revision: number; desired_state: string };

/** Machine-scoped controls (the machine owns the shared profile), separate from closing this thread's tabs. */
export function BrowserLifecycle({ machineId, stateFeed: sharedFeed }: { machineId: string; stateFeed?: BrowserStateFeed }) {
  const [resource, setResource] = useState<Resource | null>(null);
  const [confirm, setConfirm] = useState<"stop" | "reset" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/api/machines/${encodeURIComponent(machineId)}/browser`;
  const ownFeed = useMemo(() => new BrowserStateFeed(`${base}/state`), [base]);
  const stateFeed = sharedFeed ?? ownFeed;
  const currentBase = useRef(base);
  currentBase.current = base;
  useEffect(() => {
    setResource(null); setConfirm(null); setBusy(false); setError("");
    const read = async (signal: AbortSignal) => {
      try {
        const data = await apiFetchJson<{ browser: Resource | null }>(base, { signal: signal });
        if (!signal.aborted) setResource(previous =>
          previous && data.browser && previous.browser_id === data.browser.browser_id && previous.revision > data.browser.revision ? previous : data.browser);
      } catch (error) {
        if (signal.aborted) return;
        if ([401, 403, 404, 410].includes((error as {status?:number}).status ?? 0)) { setResource(null); return false; }
        throw error;
      }
    };
    const observer = observeBrowserState(stateFeed, read, {revoked: () => setResource(null)});
    return observer.stop;
  }, [base, stateFeed]);
  const send = async () => {
    if (!resource || !confirm || busy) return;
    setBusy(true); setError("");
    try {
      const next = await apiFetchJson<Resource>(`${base}/lifecycle`, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: resource.revision, operation: confirm, confirmed: true }) });
      if (currentBase.current === base) {
        setResource(previous => previous && previous.browser_id === next.browser_id && previous.revision > next.revision ? previous : next);
        setConfirm(null);
      }
    } catch { if (currentBase.current === base) setError("Could not request this change. Refresh the status and try again."); }
    finally { if (currentBase.current === base) setBusy(false); }
  };
  if (!resource) return null;
  const pending = resource.desired_state.endsWith("_pending");
  const button = "min-h-11 rounded-lg px-3 py-2 text-sm hover:bg-secondary disabled:opacity-50";
  return <section className="mt-4 space-y-2 border-t border-border pt-3" aria-label="Shared browser data">
    <p className="text-xs text-muted-foreground">Website sign-ins are shared across this Bud’s threads and saved on this machine.</p>
    {pending ? <p role="status" className="text-sm">{resource.desired_state === "reset_pending" ? "Reset" : "Stop"} pending — waiting for Bud to confirm.</p>
      : confirm ? <>
        <p className="text-sm">{confirm === "reset" ? "Delete all saved website sign-ins, history and browser data on this Bud? This closes every thread’s browser tabs." : "Stop the browser for every thread? Saved website sign-ins and browser data will be kept."}</p>
        <button className={button} disabled={busy} onClick={() => void send()}>Confirm {confirm}</button>{" "}
        <button className={button} disabled={busy} onClick={() => setConfirm(null)}>Cancel</button>
      </> : <div className="flex flex-col items-start gap-1">
        <button className={button} disabled={resource.desired_state === "stopped"} onClick={() => setConfirm("stop")}>Stop browser on this Bud</button>
        <button className={button} onClick={() => setConfirm("reset")}>Reset saved browser data</button>
      </div>}
    {resource.desired_state === "stopped" && <p className="text-xs">Browser stopped. Ask Bud to open it again when ready.</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}

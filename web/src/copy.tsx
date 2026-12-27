import { Check, Copy, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { Point, Snapshot } from "./data";

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* Refused, or missing because the page is on plain HTTP: try the older way. */ }
  const focused = document.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.cssText = "position:fixed;top:0;opacity:0";
  document.body.append(area);
  area.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    focused?.focus({ preventScroll: true });
  }
}

/** Copies the reading on screen, in the shape of /api/now. Not fetched: that could differ, and waiting can cost the right to copy. */
export function CopyReadings({ point, snap }: { point: Point; snap: Snapshot }) {
  const [result, setResult] = useState<{ ok: boolean } | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2500);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => setResult({ ok: await copyText(JSON.stringify({ point, snap }, null, 2)) });
  return (
    <>
      <button className="icon" onClick={copy} aria-label="Copy readings as JSON"
        title="Copy the current readings as JSON. Includes the hostname and IP addresses, but not processes.">
        {!result ? <Copy /> : result.ok ? <Check /> : <X />}
      </button>
      <span role="status">{result && <span className="tip">{result.ok ? "Readings copied" : "Could not copy"}</span>}</span>
    </>
  );
}

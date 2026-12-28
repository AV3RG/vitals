import { useEffect, useState } from "react";

/** Options of the server itself, which every viewer shares. */
export interface Server {
  editable: boolean;
  history_minutes: number; process_seconds: number;
  /** Options set by a command line flag, which the page can't change. */
  flags: { history_minutes: boolean; process_seconds: boolean };
  /** Preferences for browsers that have none saved. */
  defaults: Record<string, unknown>;
  /** Preferences the server accepts as defaults. */
  default_keys: string[];
}
export type Change = Partial<Pick<Server, "history_minutes" | "process_seconds" | "defaults">>;

/** Sent when the stream connects, and when any viewer changes an option. */
const CHANGED = "vitals-config";
export const serverChanged = () => dispatchEvent(new Event(CHANGED));

export function useServer() {
  const [server, setServer] = useState<Server | null>(null);
  useEffect(() => {
    let asked = 0;
    const load = () => {
      const mine = ++asked;
      fetch("/api/config")
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((s: Server) => { if (mine === asked) setServer(s); })
        .catch(() => {}); // asked again when the stream reconnects
    };
    load();
    addEventListener(CHANGED, load);
    return () => { asked = -1; removeEventListener(CHANGED, load); };
  }, []);
  return server;
}

/** Returns what went wrong, or null once saved. */
export async function saveServer(change: Change): Promise<string | null> {
  try {
    const r = await fetch("/api/config", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
    return r.ok ? null : (await r.text()) || "Not saved.";
  } catch {
    return "Not saved: can't reach the vitals service.";
  } finally {
    serverChanged(); // a refusal can also mean the page is out of date
  }
}

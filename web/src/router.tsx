import { type MouseEvent, type ReactNode, useEffect, useState } from "react";

export const PAGES = {
  cpu: "CPU", memory: "Memory", disk: "Disk", network: "Network", temperature: "Temperature", gpu: "GPU", processes: "Processes", settings: "Settings",
} as const;
export type Page = keyof typeof PAGES;

const current = (): Page | null => {
  const p = location.pathname.slice(1);
  return Object.hasOwn(PAGES, p) ? (p as Page) : null;
};

export function usePage() {
  const [page, setPage] = useState(current);
  useEffect(() => {
    const change = () => setPage(current());
    addEventListener("popstate", change);
    return () => removeEventListener("popstate", change);
  }, []);
  return page;
}

/** A real link, so middle-click and copy work, that skips the page reload. */
export function Link({ to, className, children }: { to: Page | ""; className?: string; children: ReactNode }) {
  const click = (e: MouseEvent) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    history.pushState(null, "", `/${to}`);
    dispatchEvent(new PopStateEvent("popstate"));
    scrollTo(0, 0);
  };
  return <a href={`/${to}`} className={className} onClick={click}>{children}</a>;
}

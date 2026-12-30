import type { Snapshot } from "./data";
import { bytes, pct } from "./prefs";
import { Link } from "./router";

const PARTS = [
  { key: "used", label: "In use", color: "var(--series-1)", help: "Held by apps and the kernel. Shared memory and files in tmpfs count here, because they can't simply be dropped." },
  { key: "reclaimable", label: "Reclaimable", color: "var(--series-3)", help: "Cache and buffers the kernel can give back when apps need room. Less than the whole cache, as some of it has to stay." },
  { key: "free", label: "Free", color: "var(--axis)", help: "Holding nothing right now. Free and reclaimable together are the available memory." },
] as const;

export function MemoryBreakdown({ snap, link }: { snap: Snapshot; link?: boolean }) {
  const { memory, mem_total: total, container } = snap;
  if (!memory) return null;
  return (
    <section className="panel">
      <header>
        <h2>{link ? <Link to="memory">Memory breakdown</Link> : "Memory breakdown"}</h2>
        <span className="dim">{total ? `${bytes(total)} ${container ? "limit" : "installed"}` : "–"}</span>
      </header>
      <div className="split" aria-hidden="true">
        {PARTS.map((p) => memory[p.key] > 0 && <i key={p.key} style={{ flexGrow: memory[p.key] / total, background: p.color }} />)}
      </div>
      <dl className="parts">
        {PARTS.map((p) => (
          <div key={p.key}>
            <dt><i style={{ background: p.color }} />{p.label}</dt>
            <dd><b>{total ? bytes(memory[p.key]) : "–"}</b> {total > 0 && pct((memory[p.key] / total) * 100)}</dd>
            <dd className="dim">{container && p.key === "free" ? "Left under the container's limit. The host can run out before that." : p.help}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

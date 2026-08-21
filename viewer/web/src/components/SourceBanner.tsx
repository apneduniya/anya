import type { Source, SourceInfo } from "../types.js";

/**
 * Always visible, loudly colored, impossible to miss — the whole point.
 * `agents/workflows/local-docker.md`'s own incident writeup is why this
 * exists: mock and real data being visually indistinguishable is exactly
 * what let fabricated test data get mistaken for something real.
 */
export function SourceBanner({
  sources,
  active,
  onChange,
}: {
  sources: readonly SourceInfo[];
  active: Source;
  onChange: (s: Source) => void;
}) {
  const isMock = active === "mock";
  return (
    <div
      className="source-banner"
      style={{
        background: isMock ? "var(--mock-bg)" : "var(--real-bg)",
        color: isMock ? "var(--mock-fg)" : "var(--real-fg)",
      }}
    >
      <span className="source-banner-label">
        {isMock ? "🧪 MOCK DATA" : "🔴 LIVE PRODUCTION DATA"}
      </span>
      <div className="source-switch">
        {sources.map((s) => (
          <button
            key={s.id}
            className={s.id === active ? "source-btn active" : "source-btn"}
            disabled={!s.configured}
            title={s.configured ? undefined : "Not configured in viewer/.env"}
            onClick={() => onChange(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
}

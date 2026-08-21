import { useEffect, useState } from "react";
import type { MemoryView, Source } from "../types.js";
import { api } from "../api.js";

const SCOPE_COLOR: Record<MemoryView["scope"], string> = {
  private: "#6b7280",
  organisers: "#b45309",
  group: "#1d4ed8",
  internal: "#991b1b",
};

export function MemoryList({ memories }: { memories: readonly MemoryView[] }) {
  if (memories.length === 0) return <div className="memory-empty">Nothing stored here.</div>;
  return (
    <div className="memory-list">
      {memories.map((m) => (
        <div key={m.id} className={m.validTo || m.forgottenReason ? "memory-card superseded" : "memory-card"}>
          <div className="memory-card-top">
            <span className="memory-scope-pill" style={{ background: SCOPE_COLOR[m.scope] }}>
              {m.scope}
              {m.scopeGroupJid ? ` · ${m.scopeGroupJid}` : ""}
            </span>
            <span className="memory-kind-pill">{m.kind}</span>
          </div>
          <div className="memory-content">{m.content}</div>
          <div className="memory-meta">
            observed {new Date(m.observedAt).toLocaleString()} · confidence {Math.round(m.confidence * 100)}%
            {m.forgottenReason && <div className="memory-forgotten">forgotten: {m.forgottenReason}</div>}
            {m.validTo && !m.forgottenReason && (
              <div className="memory-superseded-note">superseded {new Date(m.validTo).toLocaleString()}</div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

export function ChatMemoryPanel({ source, chatId }: { source: Source; chatId: string }) {
  const [memories, setMemories] = useState<readonly MemoryView[] | null>(null);

  useEffect(() => {
    setMemories(null);
    api.chatMemories(source, chatId).then((res) => setMemories(res.memories));
  }, [source, chatId]);

  return (
    <div className="memory-panel">
      <div className="memory-panel-header">What Anya knows relevant to this chat</div>
      {memories === null ? <div className="memory-empty">Loading…</div> : <MemoryList memories={memories} />}
    </div>
  );
}

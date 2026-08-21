import { useEffect, useState } from "react";
import type { PersonMemories as PersonMemoriesData, Source } from "../types.js";
import { api } from "../api.js";
import { MemoryList } from "./MemoryPanel.js";

export function PersonMemoriesOverlay({
  source,
  jid,
  onClose,
}: {
  source: Source;
  jid: string;
  onClose: () => void;
}) {
  const [data, setData] = useState<PersonMemoriesData | null>(null);

  useEffect(() => {
    setData(null);
    api.personMemories(source, jid).then(setData);
  }, [source, jid]);

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div className="overlay-panel" onClick={(e) => e.stopPropagation()}>
        <button className="overlay-close" onClick={onClose}>
          ✕
        </button>
        {data === null ? (
          <div className="memory-empty">Loading…</div>
        ) : (
          <>
            <div className="person-header">
              <div className="person-avatar">{data.displayName.slice(0, 2).toUpperCase()}</div>
              <div>
                <div className="person-name">{data.displayName}</div>
                <div className="person-jid">{data.jid}</div>
              </div>
            </div>
            {data.bio && <div className="person-bio">{data.bio}</div>}
            {Object.keys(data.socials).length > 0 && (
              <div className="person-socials">
                {Object.entries(data.socials).map(([platform, handle]) => (
                  <span key={platform} className="person-social-pill">
                    {platform}: {handle}
                  </span>
                ))}
              </div>
            )}
            <div className="memory-panel-header">Every memory Anya has about this person</div>
            <MemoryList memories={data.memories} />
          </>
        )}
      </div>
    </div>
  );
}

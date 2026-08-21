import { useEffect, useState } from "react";
import type { ChatSummary, Source, SourceInfo } from "./types.js";
import { api } from "./api.js";
import { SourceBanner } from "./components/SourceBanner.js";
import { ChatList } from "./components/ChatList.js";
import { ChatThread } from "./components/ChatThread.js";
import { ChatMemoryPanel } from "./components/MemoryPanel.js";
import { PersonMemoriesOverlay } from "./components/PersonMemories.js";

export function App() {
  const [sources, setSources] = useState<readonly SourceInfo[] | null>(null);
  const [source, setSource] = useState<Source>("real");
  const [chats, setChats] = useState<readonly ChatSummary[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [openPersonJid, setOpenPersonJid] = useState<string | null>(null);
  const [showMemories, setShowMemories] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .sources()
      .then((res) => {
        setSources(res.sources);
        const firstConfigured = res.sources.find((s) => s.configured);
        if (firstConfigured) setSource(firstConfigured.id);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    setSelectedChatId(null);
    setChats([]);
    // `ignore` guards against a classic race: switching Real → Mock → Real
    // quickly could let the first "Real" fetch resolve *after* the second
    // one, overwriting fresh data with stale data. Standard pattern for
    // effect-based fetching (React's own docs use this exact shape).
    let ignore = false;
    api
      .chats(source)
      .then((res) => {
        if (!ignore) setChats(res.chats);
      })
      .catch((e: Error) => {
        if (!ignore) setError(e.message);
      });
    return () => {
      ignore = true;
    };
  }, [source]);

  const selectedChat = chats.find((c) => c.chatId === selectedChatId) ?? null;

  if (error) {
    return (
      <div className="app-error">
        <h2>Couldn't reach the viewer API</h2>
        <p>{error}</p>
        <p>Is the server running? See README.md — <code>pnpm dev</code> from the viewer/ directory.</p>
      </div>
    );
  }

  if (!sources) return <div className="app-loading">Loading…</div>;

  return (
    <div className="app">
      <SourceBanner sources={sources} active={source} onChange={setSource} />
      <div className="app-body">
        <ChatList chats={chats} selected={selectedChatId} onSelect={setSelectedChatId} />
        {selectedChat ? (
          <>
            <ChatThread source={source} chat={selectedChat} onSenderClick={setOpenPersonJid} />
            <div className="memory-sidebar">
              <button className="memory-toggle" onClick={() => setShowMemories((v) => !v)}>
                {showMemories ? "Hide memories »" : "« Show memories"}
              </button>
              {showMemories && <ChatMemoryPanel source={source} chatId={selectedChat.chatId} />}
            </div>
          </>
        ) : (
          <div className="app-empty-state">
            <p>Select a chat on the left to see everything stored for it.</p>
          </div>
        )}
      </div>
      {openPersonJid && (
        <PersonMemoriesOverlay source={source} jid={openPersonJid} onClose={() => setOpenPersonJid(null)} />
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import type { ChatSummary, MessageView, Source } from "../types.js";
import { api } from "../api.js";
import { MessageBubble } from "./MessageBubble.js";

export function ChatThread({
  source,
  chat,
  onSenderClick,
}: {
  source: Source;
  chat: ChatSummary;
  onSenderClick: (jid: string) => void;
}) {
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  // A ref, not just the `loadingMore` state above: `onScroll` can fire
  // several times before React re-renders with the state update, and a
  // state-only guard let two rapid scroll events both pass the check and
  // fetch the same page twice. A ref reads synchronously, so the second
  // call sees the flag the first one just set.
  const fetchingMore = useRef(false);

  useEffect(() => {
    setMessages([]);
    setNextCursor(null);
    setLoading(true);
    fetchingMore.current = false;
    let ignore = false;
    api
      .messages(source, chat.chatId, null)
      .then((res) => {
        if (ignore) return;
        // Server returns newest-first; the thread renders oldest-first
        // (top-to-bottom), same as real WhatsApp.
        setMessages([...res.messages].reverse());
        setNextCursor(res.nextCursor);
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, [source, chat.chatId]);

  useEffect(() => {
    // Land at the bottom (newest message) on first load of a chat.
    if (!loading) scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [loading, chat.chatId]);

  async function loadOlder() {
    if (!nextCursor || fetchingMore.current) return;
    fetchingMore.current = true;
    setLoadingMore(true);
    const container = scrollRef.current;
    const prevHeight = container?.scrollHeight ?? 0;
    try {
      const res = await api.messages(source, chat.chatId, nextCursor);
      setMessages((prev) => [...[...res.messages].reverse(), ...prev]);
      setNextCursor(res.nextCursor);
      // Keep the viewport anchored on the message the user was looking at
      // rather than jumping to the top once older messages are prepended.
      requestAnimationFrame(() => {
        if (container) container.scrollTop = container.scrollHeight - prevHeight;
      });
    } finally {
      fetchingMore.current = false;
      setLoadingMore(false);
    }
  }

  function handleScroll() {
    if (scrollRef.current && scrollRef.current.scrollTop < 80) void loadOlder();
  }

  return (
    <div className="chat-thread">
      <div className="chat-thread-header">
        <span className="chat-thread-title">{chat.label}</span>
        <span className="chat-thread-count">{chat.messageCount} messages stored</span>
      </div>
      <div className="chat-thread-scroll" ref={scrollRef} onScroll={handleScroll}>
        {loading && <div className="thread-status">Loading…</div>}
        {!loading && nextCursor && (
          <div className="thread-status">{loadingMore ? "Loading older messages…" : "Scroll up for more"}</div>
        )}
        {!loading && !nextCursor && messages.length > 0 && (
          <div className="thread-status">— start of this chat's stored history —</div>
        )}
        {messages.map((m, i) => (
          <MessageBubble
            key={m.id}
            message={m}
            source={source}
            onSenderClick={onSenderClick}
            showSenderName={chat.isGroup && (i === 0 || messages[i - 1]?.senderJid !== m.senderJid)}
          />
        ))}
      </div>
    </div>
  );
}

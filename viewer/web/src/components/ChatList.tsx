import { useMemo, useState } from "react";
import type { ChatSummary } from "../types.js";

function initials(label: string): string {
  const [first, second] = label.trim().split(/\s+/).filter(Boolean);
  if (!first) return "?";
  if (!second) return first.slice(0, 2).toUpperCase();
  return ((first[0] ?? "") + (second[0] ?? "")).toUpperCase();
}

function hue(label: string): number {
  let h = 0;
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) % 360;
  return h;
}

function relativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(iso).toLocaleDateString();
}

export function ChatList({
  chats,
  selected,
  onSelect,
}: {
  chats: readonly ChatSummary[];
  selected: string | null;
  onSelect: (chatId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(
    () =>
      query.trim().length === 0
        ? chats
        : chats.filter((c) => c.label.toLowerCase().includes(query.toLowerCase())),
    [chats, query],
  );

  return (
    <div className="chat-list">
      <input
        className="chat-search"
        placeholder="Search chats…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="chat-list-scroll">
        {filtered.length === 0 && <div className="chat-list-empty">No chats found.</div>}
        {filtered.map((chat) => (
          <button
            key={chat.chatId}
            className={chat.chatId === selected ? "chat-row selected" : "chat-row"}
            onClick={() => onSelect(chat.chatId)}
          >
            <div
              className="chat-avatar"
              style={{ background: `hsl(${hue(chat.label)}, 45%, 55%)` }}
            >
              {chat.isGroup ? "👥" : initials(chat.label)}
            </div>
            <div className="chat-row-body">
              <div className="chat-row-top">
                <span className="chat-row-name">{chat.label}</span>
                <span className="chat-row-time">{relativeTime(chat.lastMessageAt)}</span>
              </div>
              <div className="chat-row-snippet">{chat.lastMessageSnippet || " "}</div>
            </div>
            <div className="chat-row-count">{chat.messageCount}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

import type {
  ChatSummary,
  MemoryView,
  MessageView,
  PersonMemories,
  Source,
  SourceInfo,
} from "./types.js";

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  sources: () => getJson<{ sources: readonly SourceInfo[] }>("/api/sources"),
  chats: (source: Source) => getJson<{ chats: readonly ChatSummary[] }>(`/api/chats?source=${source}`),
  messages: (source: Source, chatId: string, cursor: string | null) =>
    getJson<{ messages: readonly MessageView[]; nextCursor: string | null }>(
      `/api/chats/${encodeURIComponent(chatId)}/messages?source=${source}` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""),
    ),
  chatMemories: (source: Source, chatId: string) =>
    getJson<{ memories: readonly MemoryView[] }>(
      `/api/chats/${encodeURIComponent(chatId)}/memories?source=${source}`,
    ),
  personMemories: (source: Source, jid: string) =>
    getJson<PersonMemories>(`/api/people/${encodeURIComponent(jid)}/memories?source=${source}`),
  attachmentUrl: (source: Source, id: string) =>
    `/api/attachments/${encodeURIComponent(id)}/content?source=${source}`,
};

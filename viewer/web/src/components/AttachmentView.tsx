import type { AttachmentSummary, Source } from "../types.js";
import { api } from "../api.js";

function formatBytes(n: number | null): string {
  if (n === null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentView({ source, attachment }: { source: Source; attachment: AttachmentSummary }) {
  if (attachment.status !== "stored") {
    return (
      <div className="attachment-missing">
        [{attachment.kind}: {attachment.status === "evicted" ? "evicted (retention policy)" : "capture failed"}]
      </div>
    );
  }

  const url = api.attachmentUrl(source, attachment.id);

  switch (attachment.kind) {
    case "image":
    case "sticker":
      return <img className="attachment-media" src={url} alt={attachment.fileName ?? attachment.kind} loading="lazy" />;
    case "video":
      return <video className="attachment-media" src={url} controls preload="none" />;
    case "audio":
      return <audio className="attachment-audio" src={url} controls preload="none" />;
    case "document":
      return (
        <a className="attachment-document" href={url} target="_blank" rel="noreferrer">
          📄 {attachment.fileName ?? "document"}
          {attachment.fileSize !== null && (
            <span className="attachment-size"> · {formatBytes(attachment.fileSize)}</span>
          )}
        </a>
      );
  }
}

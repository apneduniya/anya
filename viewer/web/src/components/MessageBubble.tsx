import type { MessageView, Source } from "../types.js";
import { AttachmentView } from "./AttachmentView.js";

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function MessageBubble({
  message,
  showSenderName,
  source,
  onSenderClick,
}: {
  message: MessageView;
  showSenderName: boolean;
  source: Source;
  onSenderClick: (jid: string) => void;
}) {
  return (
    <div className={message.isAnya ? "bubble-row mine" : "bubble-row"}>
      <div className={message.isAnya ? "bubble mine" : "bubble"}>
        {showSenderName && !message.isAnya && (
          <button className="bubble-sender" onClick={() => onSenderClick(message.senderJid)}>
            {message.senderName}
          </button>
        )}
        {message.retractedAt ? (
          <div className="bubble-retracted">
            🚫 This message was retracted{message.retractedReason ? ` — "${message.retractedReason}"` : ""}
            <div className="bubble-retracted-original">Original: {message.body}</div>
          </div>
        ) : (
          <>
            {message.attachments.map((a) => (
              <div key={a.id} className="bubble-attachment">
                <AttachmentView source={source} attachment={a} />
              </div>
            ))}
            {message.body && <div className="bubble-text">{message.body}</div>}
          </>
        )}
        <div className="bubble-time">{formatTime(message.sentAt)}</div>
      </div>
    </div>
  );
}

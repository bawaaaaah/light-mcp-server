import "../lieu.css";
import { useEffect, type ReactElement } from "react";
import { useT } from "../i18n-context";

/** What a page tells after an action: a failure, something done anyway but to know, or a plain information. */
export interface PageNote {
  kind: "error" | "warning" | "info";
  text: string;
}

/** `null` clears; an empty text is no note. */
export const note = (kind: PageNote["kind"], text: string): PageNote | null => (text ? { kind, text } : null);

/** An information fades by itself after this long (a failure or a warning waits to be read and closed). */
const INFO_MS = 8000;

/**
 * The message of a page, in view wherever the action was (a toast at the bottom of the window, over the page): a live region
 * read at once (an alert for a failure, a status otherwise), closed by its ✕ or, for an information, by itself.
 */
export function PageMessage({ message, onClose }: { message: PageNote | null; onClose: () => void }): ReactElement | null {
  const t = useT();
  useEffect(() => {
    if (message?.kind !== "info") return;
    const timer = setTimeout(onClose, INFO_MS);
    return () => clearTimeout(timer);
  }, [message, onClose]);
  if (!message) return null;
  return (
    <div className={`page-message ${message.kind}`} role={message.kind === "error" ? "alert" : "status"}>
      <span>{message.text}</span>
      <button type="button" className="ghost" aria-label={t.lieu.dismiss} onClick={onClose}>✕</button>
    </div>
  );
}

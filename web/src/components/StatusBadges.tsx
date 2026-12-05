import { useEffect, useState, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { Modal } from "./Modal";

/** One state the header reports: standby, another console, the live AI, parked channels, a running program. */
export interface StatusEntry {
  key: string;
  /** The badge's class (« badge standby », « badge conflict »). */
  className: string;
  /** What the wide header shows. */
  text: string;
  /** The glyph (and the number, if any) the compact header shows. */
  icon: string;
  count?: number;
  /** The state in words, for a screen reader and the list. */
  label: string;
  title: string;
  /** Where the badge leads (the console, the show), when it leads anywhere. */
  onClick?: () => void;
}

/**
 * The header's state badges. On a computer each is a badge with its words. On a narrow screen they would not
 * fit the one-line header and were cut: they become one finger-sized badge that always fits, « 🔧 3 » for a
 * single state (it goes where the badge went), « ⚠ n » for several (it opens the list, each with its words and
 * its action).
 */
export function StatusBadges({ entries, narrow }: { entries: StatusEntry[]; narrow: boolean }): ReactElement | null {
  const t = useT();
  const [list, setList] = useState(false);
  // the list is only for what is on screen: once the badge is gone (no state left, a wide screen) it stays shut for the next time
  const showable = narrow && entries.length > 0;
  useEffect(() => {
    if (!showable) setList(false);
  }, [showable]);
  if (!entries.length) return null;
  if (!narrow) {
    return (
      <>
        {entries.map((e) =>
          e.onClick ? (
            <button key={e.key} className={e.className} title={e.title} onClick={e.onClick}>
              {e.text}
            </button>
          ) : (
            <span key={e.key} className={e.className} title={e.title}>
              {e.text}
            </span>
          ),
        )}
      </>
    );
  }
  const one = entries.length === 1 ? entries[0]! : null;
  const label = one ? one.label : `${t.statesTitle}${t.colon} ${entries.map((e) => e.label).join(", ")}`;
  const goes = one?.onClick;
  return (
    <>
      <button
        className={`${one ? one.className : "badge conflict"} status-compact`}
        title={one ? one.title : label}
        aria-label={label}
        aria-haspopup={goes ? undefined : "dialog"}
        onClick={goes ?? (() => setList(true))}
      >
        {one ? `${one.icon}${one.count ?? ""}` : `⚠ ${entries.length}`}
      </button>
      {list && (
        <Modal label={t.statesTitle} className="sheet" onClose={() => setList(false)}>
          <h2 className="sheet-name">{t.statesTitle}</h2>
          <ul className="status-list">
            {entries.map((e) => (
              <li key={e.key}>
                <strong>{e.label}</strong>
                <p className="hint">{e.title}</p>
                {e.onClick && (
                  <button
                    onClick={() => {
                      setList(false);
                      e.onClick?.();
                    }}
                  >
                    {t.open}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <button className="primary status-close" onClick={() => setList(false)}>
            {t.close}
          </button>
        </Modal>
      )}
    </>
  );
}

import { useEffect, useRef, useState, type ReactElement } from "react";

/** Under this width (px), and only if its text is wider than its box, the page's name would show as a fragment: it is hidden instead. */
const MIN_SHOWN_PX = 36;

/**
 * The page's name in the narrow header. It gives way to what the header reports, with an ellipsis; when too
 * little is left to read (about three letters) it is hidden, never shown as a stub. It stays in the page for a
 * screen reader.
 */
export function PageTitle({ text }: { text: string }): ReactElement {
  const box = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // a short word that fits whole (« MIDI » is about 31 px) stays shown: only one wider than its box would be a stub.
    // The text's own width (a Range, exact to a fraction of a pixel) against the room it has: scrollWidth and clientWidth are rounded
    const measure = () => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const room = el.getBoundingClientRect().width;
      setCut(room < MIN_SHOWN_PX && range.getBoundingClientRect().width > room + 0.01);
    };
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    measure();
    return () => watch.disconnect();
  }, [text]);
  return (
    <span ref={box} className={cut ? "page-title title-cut" : "page-title"}>
      {text}
    </span>
  );
}

import { useEffect, useRef, useState, type ReactElement } from "react";

/** Under this width (px) the page's name would show as a fragment of a letter: it is hidden instead. */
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
    const measure = () => setCut(el.getBoundingClientRect().width < MIN_SHOWN_PX);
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

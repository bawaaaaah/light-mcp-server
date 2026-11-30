import { useEffect, useRef, type RefObject } from "react";
import { DialogStack } from "../dialog-stack";
import { wrappedFocus } from "../focus-trap";

/** The overlays open now: an editor can open another over itself, and only the top one answers the keyboard. */
const dialogs = new DialogStack<object>();
/** The page's scroll lock as it was before the first overlay opened, put back when the last one closes. */
let pageOverflow = "";

const FOCUSABLE = "input, select, textarea, button, summary, [href], [tabindex]";

/**
 * What an overlay owns while it is open, shared by the editors' Modal and the page drawer: the page behind
 * does not scroll; the focus goes in (`initialFocus`, else the first field); with `onClose`, Escape closes it
 * and Tab goes round inside it, wherever the focus is; and the focus goes back to what opened it
 * (`returnFocus`, else what had it when the overlay opened) once it closes.
 *
 * Without `onClose` (an editor closes by its own buttons) Escape is left alone, but Tab still goes round inside
 * (a dialog that says `aria-modal` keeps the keyboard in), with the scroll lock and the first focus.
 */
export function useDialogBehaviour(
  box: RefObject<HTMLElement | null>,
  { active = true, onClose, initialFocus, returnFocus }: { active?: boolean; onClose?: () => void; initialFocus?: () => HTMLElement | null | undefined; returnFocus?: RefObject<HTMLElement | null> },
): void {
  const close = useRef(onClose);
  close.current = onClose;
  const first = useRef(initialFocus);
  first.current = initialFocus;
  useEffect(() => {
    if (!active) return;
    const opener = close.current ? (document.activeElement as HTMLElement | null) : null;
    const back = returnFocus?.current ?? null;
    const me = {};
    if (dialogs.push(me).first) pageOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    (first.current?.() ?? box.current?.querySelector<HTMLElement>("input, select, textarea, button"))?.focus({ preventScroll: true });
    // a quick choice owns the keyboard wherever the focus is (a press on the backdrop sends it to the page): at the document, before
    // the page behind sees a key (the digits switch dashboards there)
    const keys = (e: KeyboardEvent) => {
      if (!dialogs.isTop(me)) return; // another window is over this one: it takes the keys
      // without a way out, only the Tab trap applies: Escape and the page's own keys are not ours to take
      if (!close.current && e.key !== "Tab") return;
      // Keys from inside must reach controls such as trees and radio groups before their propagation stops.
      if (e.key !== "Escape" && e.key !== "Tab" && e.target instanceof Node && box.current?.contains(e.target)) return;
      // an editor's own Tab handlers (a picker that wraps inside it) still get the key: only a way-out dialog owns it
      if (close.current) e.stopPropagation();
      if (e.key === "Escape") {
        close.current?.();
        return;
      }
      if (e.key !== "Tab") return;
      // the focus goes round inside the dialog, and comes back into it when it was outside
      const items = [...(box.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);
      if (!items.length) return;
      const focused = document.activeElement as HTMLElement | null;
      // inside the window but on something that is not a tab stop (a section focused on purpose, the window itself):
      // the browser goes on from there, unless no control lies the way the key goes, then the focus goes round
      if (focused && box.current?.contains(focused) && !items.includes(focused)) {
        const way = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
        if (items.some((item) => focused.compareDocumentPosition(item) & way)) return;
        const around = items[e.shiftKey ? items.length - 1 : 0];
        if (around) {
          e.preventDefault();
          around.focus();
        }
        return;
      }
      const to = items.includes(focused as HTMLElement) ? wrappedFocus(items, focused, e.shiftKey) : items[e.shiftKey ? items.length - 1 : 0];
      if (to) {
        e.preventDefault();
        to.focus();
      }
    };
    document.addEventListener("keydown", keys, true);
    return () => {
      document.removeEventListener("keydown", keys, true);
      const gone = dialogs.remove(me);
      if (gone.last) document.body.style.overflow = pageOverflow;
      // under another window that closed first, the focus stays where that one left it
      if (gone.wasTop) (back ?? opener)?.focus?.({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the refs are read once per opening; `active` is what restarts it
  }, [active]);
}

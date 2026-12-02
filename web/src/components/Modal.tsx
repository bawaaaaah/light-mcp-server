import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type RefObject, type ReactNode, type ReactPortal } from "react";
import { createPortal } from "react-dom";
import { useDialogBehaviour, type DialogLayer } from "../hooks/useDialogBehaviour";
import { guardPassed } from "../preview-first";

/**
 * An editor over the page (docs/specs/ui-dashboards.md, « Éditeurs ») : opened from the bottom of a
 * long list, it shows where the eye is, not at the top of the page. Full screen on a phone; a long
 * editor scrolls in it, the page behind stays put. Never closed by a tap beside it (on a tablet it
 * must not lose an edit): by the editor's own buttons, and by back and Escape where the editor says so.
 *
 * Every modal keeps Tab inside it and gives the focus back to what opened it (or to `returnFocus` when that is gone).
 * `onClose` turns it into a quick choice (the preview before a launch): Escape and a press on the backdrop call it
 * too. Only the top window answers the keyboard (see hooks/useDialogBehaviour.ts).
 *
 * The browser's back button calls `onBack`, else what the editor inside registered with `useModalBack` (it holds the
 * draft and knows whether there is something to lose), else `onClose`. Without `onClose`, Escape calls what the editor
 * registered too, wherever the focus is. The backdrop calls `onClose` only.
 *
 * A Modal opened from within another one is over it, with the focus and the keys, even when both open in the same render
 * (React registers the inner one first): each tells the stack which Modal holds it (`DialogLayer`).
 */
export function Modal({ label, className, onClose, onBack, returnFocus, children }: { label: string; /** e.g. « narrow » for a short form */ className?: string; /** a way out that loses nothing */ onClose?: () => void; /** the browser's back button only (an editor that has nothing to lose, or asks first) */ onBack?: () => void; /** where the focus goes back when what opened the dialog is gone (a menu that closed itself): e.g. the row it was opened from */ returnFocus?: () => HTMLElement | null; children: ReactNode }): ReactPortal {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const openedAt = useRef(performance.now());
  const pressedBackdrop = useRef(false);
  const back = useRef(onBack);
  back.current = onBack;
  /** The way back an editor inside registered (useModalBack). */
  const registered = useRef<(() => void) | undefined>(undefined);
  const holder = useContext(Layer);
  const [layer] = useState<DialogLayer>(() => ({ parent: holder }));
  useDialogBehaviour(box, {
    layer,
    onClose,
    onBack: () => (back.current ?? registered.current ?? close.current)?.(),
    onEscape: () => (registered.current ? (registered.current(), true) : false),
    returnFocus,
  });
  return createPortal(
    <div
      className="modal-backdrop"
      // on click, not on pointer down: closing at the touch would let the click that follows land on what is under the finger;
      // and the press must have started on the backdrop: one that began in the dialog and ended outside is not a way out
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const started = pressedBackdrop.current;
        pressedBackdrop.current = false;
        if (close.current && started && e.target === e.currentTarget && guardPassed(performance.now(), openedAt.current)) close.current();
      }}
    >
      <div ref={box} className={className ? `modal ${className}` : "modal"} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onKeyDown={onClose ? (e) => keepInside(e) : undefined}>
        <Layer.Provider value={layer}>
          <ModalBack.Provider value={registered}>{children}</ModalBack.Provider>
        </Layer.Provider>
      </div>
    </div>,
    document.body,
  );
}

/**
 * A quick choice keeps its keys from the page's own handlers (the digits switch dashboards there), the keys of a window
 * opened from it too: they reach this handler through React's tree from another portal. All but that window's Escape:
 * stopping it here would stop the native event too, before the inner editor's Escape (at the document, see
 * hooks/useDialogBehaviour.ts) hears it.
 */
function keepInside(e: KeyboardEvent<HTMLDivElement>): void {
  if (e.key !== "Escape" || (e.target instanceof Node && e.currentTarget.contains(e.target))) e.stopPropagation();
}

/** The Modal around this component (undefined outside a Modal): the one a Modal opened here is held by. */
const Layer = createContext<DialogLayer | undefined>(undefined);

/** The slot of the nearest Modal where the editor inside puts its way back (undefined outside a Modal). */
const ModalBack = createContext<RefObject<(() => void) | undefined> | undefined>(undefined);

/**
 * Makes `back` the answer of the Modal around this component to the browser's back button and to Escape (its latest
 * version is called). Outside a Modal, nothing: the component closes by its own buttons only.
 */
export function useModalBack(back: () => void): void {
  const slot = useContext(ModalBack);
  const latest = useRef(back);
  latest.current = back;
  useEffect(() => {
    if (!slot) return;
    const mine = () => latest.current();
    slot.current = mine;
    return () => {
      if (slot.current === mine) slot.current = undefined;
    };
  }, [slot]);
}

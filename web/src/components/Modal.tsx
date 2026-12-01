import { useRef, type ReactNode, type ReactPortal } from "react";
import { createPortal } from "react-dom";
import { useDialogBehaviour } from "../hooks/useDialogBehaviour";
import { guardPassed } from "../preview-first";

/**
 * An editor over the page (docs/specs/ui-dashboards.md, « Éditeurs ») : opened from the bottom of a
 * long list, it shows where the eye is, not at the top of the page. Full screen on a phone; a long
 * editor scrolls in it, the page behind stays put. Closed by the editor's own buttons only: a tap
 * beside it on a tablet must not lose an edit.
 *
 * Every modal keeps Tab inside it and gives the focus back to what opened it (or to `returnFocus` when that is gone).
 * `onClose` turns it into a quick choice (the preview before a launch): Escape and a press on the backdrop call it
 * too. Only the top window answers the keyboard (see hooks/useDialogBehaviour.ts).
 */
export function Modal({ label, className, onClose, returnFocus, children }: { label: string; /** e.g. « narrow » for a short form */ className?: string; /** a way out that loses nothing */ onClose?: () => void; /** where the focus goes back when what opened the dialog is gone (a menu that closed itself): e.g. the row it was opened from */ returnFocus?: () => HTMLElement | null; children: ReactNode }): ReactPortal {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const openedAt = useRef(performance.now());
  const pressedBackdrop = useRef(false);
  useDialogBehaviour(box, { onClose, returnFocus });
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
      <div ref={box} className={className ? `modal ${className}` : "modal"} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onKeyDown={onClose ? (e) => e.stopPropagation() : undefined}>
        {children}
      </div>
    </div>,
    document.body,
  );
}

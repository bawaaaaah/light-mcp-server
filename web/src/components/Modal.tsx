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
 * `onClose` turns it into a quick choice (the preview before a launch): Escape and a press on the
 * backdrop call it, Tab stays inside, and the focus goes back to what opened it. Without it nothing
 * of that applies and an editor behaves as it always did.
 */
export function Modal({ label, className, onClose, children }: { label: string; /** e.g. « narrow » for a short form */ className?: string; /** a way out that loses nothing */ onClose?: () => void; children: ReactNode }): ReactPortal {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const openedAt = useRef(performance.now());
  const pressedBackdrop = useRef(false);
  useDialogBehaviour(box, { onClose });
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

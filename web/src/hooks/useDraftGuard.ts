import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useAsk } from "../components/AskConfirm";
import { useModalBack } from "../components/Modal";
import { useT } from "../i18n-context";

/** A popup opened from the editor (a floating picker, a menu, a colour list): its own Escape closes it, not the editor. */
const POPUP = '[role="dialog"], [role="menu"], [role="listbox"]';

/**
 * The way out of an editor that holds a draft (docs/specs/ui-dashboards.md, « Éditeurs »): « Fermer », the browser's
 * back button (through the Modal around it, `useModalBack`) and Escape (`onKeyDown`, put on the editor's root) all call
 * `requestClose`. An untouched draft (`changed()` false) closes at once; a changed one asks `message` first
 * (« Abandonner » / « Continuer l’édition »), then closes on « Abandonner ». The question is `askConfirm`: a « oui » in
 * its first moments is the second press of a double click and is ignored, and it answers « non » when the editor is
 * unmounted under it.
 *
 * Escape is taken in the bubbling phase, after what is open inside the editor: a field giving its value back, a
 * picker emptying its search or a popup closing stops it or marks it handled first, and the editor stays open.
 */
export function useDraftGuard({ changed, message, close }: { changed: () => boolean; message: string; close: () => void }): {
  requestClose: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
} {
  const t = useT();
  const ask = useAsk();
  const requestClose = (): void => {
    if (!changed()) return close();
    // asked again while the question is open (back pressed twice), askConfirm answers « non » at once: the open one stays
    void ask(message, { danger: true, yes: t.draftGuard.discard, no: t.draftGuard.keep }).then((yes) => yes && close());
  };
  useModalBack(requestClose);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>): void => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    // inside a popup that is not the editor's own window (one inline, or one in a portal whose events still reach here)
    const popup = e.target instanceof Element ? e.target.closest(POPUP) : null;
    if (popup && popup !== e.currentTarget.closest('[role="dialog"]')) return;
    // handled here: a dialog of an outer editor (a portal's events reach its React parents) does not ask as well
    e.preventDefault();
    e.stopPropagation();
    requestClose();
  };
  return { requestClose, onKeyDown };
}

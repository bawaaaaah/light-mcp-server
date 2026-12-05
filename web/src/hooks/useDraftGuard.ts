import { useRef, useState } from "react";
import { useAsk, useUnmountSignal } from "../components/AskConfirm";
import { useModalBack } from "../components/Modal";
import { useT } from "../i18n-context";

/**
 * The way out of an editor that holds a draft (docs/specs/ui-dashboards.md, « Fermeture et brouillon »): « Fermer », the
 * browser's back button and Escape (both through the Modal around it, `useModalBack`, Escape coming after what is open
 * inside the editor) all call `requestClose`. An untouched draft (`changed()` false) closes at once; a changed one asks
 * `message` first (« Abandonner » / « Continuer l’édition »), then closes on « Abandonner ». The question is
 * `askConfirm`: a « oui » in its first moments is the second press of a double click and is ignored, and it answers
 * « non » when the editor is unmounted under it.
 *
 * A save in progress (`track`) greys « Fermer » (`saving`) and holds the way out: once it ends, an editor the save closed
 * is gone and nothing more is done; one still open is closed or asked about as usual. From the answer « Abandonner »
 * until `close` has finished (a movement look being deleted), another way out does nothing: no second question.
 */
export function useDraftGuard({ changed, message, close, beforeClose }: { changed: () => boolean; message: string; close: () => void | Promise<void>; /** called first at every way out (the editor stops what it was waiting for: a listening) */ beforeClose?: () => void }): {
  requestClose: () => void;
  saving: boolean;
  track: (save: Promise<unknown>) => Promise<void>;
} {
  const t = useT();
  const ask = useAsk();
  const unmounted = useUnmountSignal();
  const [saving, setSaving] = useState(false);
  const pendingSave = useRef<Promise<unknown> | undefined>(undefined);
  const closing = useRef(false);
  /** The editor's latest `changed` and `close`: a way out that waited for a save reads the draft and the id saved since. */
  const latest = useRef({ changed, close });
  latest.current = { changed, close };
  const track = async (save: Promise<unknown>): Promise<void> => {
    const mine = save.catch(() => undefined);
    pendingSave.current = mine;
    setSaving(true);
    await mine;
    if (pendingSave.current !== mine) return;
    pendingSave.current = undefined;
    if (!unmounted().aborted) setSaving(false);
  };
  const leave = (): void => {
    closing.current = true;
    void Promise.resolve(latest.current.close()).finally(() => {
      closing.current = false;
    });
  };
  const requestClose = async (): Promise<void> => {
    beforeClose?.();
    if (closing.current) return;
    const save = pendingSave.current;
    if (save) {
      await save;
      // the save closed the editor (or another way out did meanwhile): nothing left to close
      if (unmounted().aborted || closing.current) return;
    }
    if (!latest.current.changed()) return leave();
    // the question is the window on top: back and Escape answer it (« non »), they do not reach this editor while it is open
    const yes = await ask(message, { danger: true, yes: t.draftGuard.discard, no: t.draftGuard.keep });
    if (yes && !closing.current) leave();
  };
  const wayOut = (): void => void requestClose();
  useModalBack(wayOut);
  return { requestClose: wayOut, saving, track };
}

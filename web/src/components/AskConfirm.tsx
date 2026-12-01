import "../lieu.css";
import { createRoot } from "react-dom/client";
import type { Texts } from "../i18n";
import { useT } from "../i18n-context";
import { guardPassed } from "../preview-first";
import { Modal } from "./Modal";

/**
 * Asks a yes or no in the built-in dialog (the Modal of the Library), in place of the browser's `window.confirm`.
 * `message` may hold line breaks (a list of uses); `yes` names the action (default « Confirmer »); `danger` styles it as a
 * deletion. A « oui » in the first moments (SHEET_GUARD_MS) is ignored: it is the second press of a double click. Resolves true on the yes, false on « Annuler », Escape or the backdrop; the focus starts on « Annuler ».
 * One question at a time: asked while another is open (a double click), it answers false at once, and the first stays alone.
 */
let open = false;
export function askConfirm(t: Texts, message: string, options: { yes?: string; danger?: boolean } = {}): Promise<boolean> {
  if (open) return Promise.resolve(false);
  open = true;
  // the second press of a double click on the button that asked lands on « Confirmer »: a « oui » before the guard is that press
  const openedAt = performance.now();
  return new Promise((resolve) => {
    const host = document.createElement("div");
    let root: ReturnType<typeof createRoot> | undefined;
    const answer = (value: boolean) => {
      open = false;
      resolve(value);
      // after the dialog's own clean-up (the focus goes back to what opened it)
      queueMicrotask(() => {
        root?.unmount();
        host.remove();
      });
    };
    try {
      document.body.appendChild(host);
      // an error while the window is drawn answers « non » and frees the flag: later questions are not lost
      root = createRoot(host, { onUncaughtError: (error) => { console.error(error); answer(false); } });
    } catch (e) {
      // a window that cannot be shown must not leave every later question answered « non » without a word
      open = false;
      host.remove();
      throw e;
    }
    root.render(
      <Modal label={message.split("\n")[0]!} className="narrow library-dialog ask-confirm" onClose={() => answer(false)}>
        <p className="ask-confirm-text">{message}</p>
        <div className="row">
          <button type="button" onClick={() => answer(false)}>{t.cancel}</button>
          <button type="button" className={options.danger ? "danger" : "primary"} onClick={() => guardPassed(performance.now(), openedAt) && answer(true)}>{options.yes ?? t.lieu.confirmYes}</button>
        </div>
      </Modal>,
    );
  });
}

/** `askConfirm` bound to the interface's language, for a component: `const ask = useAsk(); … await ask(message)`. */
export function useAsk(): (message: string, options?: { yes?: string; danger?: boolean }) => Promise<boolean> {
  const t = useT();
  return (message, options) => askConfirm(t, message, options);
}

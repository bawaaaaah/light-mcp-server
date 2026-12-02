import "../lieu.css";
import { useCallback, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import type { Texts } from "../i18n";
import { useT } from "../i18n-context";
import { guardPassed } from "../preview-first";
import { Modal } from "./Modal";

/**
 * Asks a yes or no in the built-in dialog (the Modal of the Library), in place of the browser's `window.confirm`.
 * `message` may hold line breaks (a list of uses); `yes` names the action (default « Confirmer »), `no` the refusal (default « Annuler »); `danger` styles it as a
 * deletion. A « oui » in the first moments (SHEET_GUARD_MS) is ignored: it is the second press of a double click. Resolves true on the yes, false on « Annuler », Escape or the backdrop; the focus starts on « Annuler ».
 * It closes, answering false, when the page that asked goes away (its root leaving the document or <main>), and when
 * `signal` aborts: a question asked from an editor in a portal (the Modal, outside <main>) has no page to watch, so the
 * editor passes the signal of its own unmount (`useAsk` does).
 * One question at a time: asked while another is open (a double click), it answers false at once, and the first stays alone.
 */
let open = false;
export interface AskOptions {
  yes?: string;
  danger?: boolean;
  /** Names the refusal (default « Annuler »), e.g. « Continuer l’édition ». */
  no?: string;
  /** Aborted: the question closes and answers false (the editor that asked was unmounted). */
  signal?: AbortSignal;
}
export function askConfirm(t: Texts, message: string, options: AskOptions = {}): Promise<boolean> {
  if (open || options.signal?.aborted) return Promise.resolve(false);
  open = true;
  // the second press of a double click on the button that asked lands on « Confirmer »: a « oui » before the guard is that press (a key press, detail 0, is deliberate)
  const openedAt = performance.now();
  return new Promise((resolve) => {
    const host = document.createElement("div");
    let root: ReturnType<typeof createRoot> | undefined;
    // the page that asked, and the way of knowing it is gone. A back button or a hash change is answered by usePageHistory (closeTopDialog: the question, on top of the dialog stack, answers « non » and the page stays), not here: a second listener closed it first and the history then asked about the editor under it
    const asker = document.activeElement instanceof Element ? document.activeElement.closest("main > *") : null;
    // gone: out of the document (a sign-in screen, an unmounted page) or no longer a child of <main>; the check is two reads, cheap enough for every mutation
    const watching = asker ? new MutationObserver(() => (asker.isConnected && asker.parentElement?.localName === "main") || answer(false)) : undefined;
    let answered = false;
    const leave = () => answer(false);
    const answer = (value: boolean) => {
      // one answer only: a late one must not free the flag of the next question
      if (answered) return;
      answered = true;
      options.signal?.removeEventListener("abort", leave);
      watching?.disconnect();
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
    options.signal?.addEventListener("abort", leave);
    // watched from the body, which outlives everything: a sign-in screen replacing the whole interface leaves <main> unobserved
    watching?.observe(document.body, { childList: true, subtree: true });
    root.render(
      <Modal label={message.split("\n")[0]!} className="narrow library-dialog ask-confirm" onClose={() => answer(false)}>
        <p className="ask-confirm-text">{message}</p>
        <div className="row">
          <button type="button" onClick={() => answer(false)}>{options.no ?? t.cancel}</button>
          <button type="button" className={options.danger ? "danger" : "primary"} onClick={(e) => (e.detail === 0 || guardPassed(performance.now(), openedAt)) && answer(true)}>{options.yes ?? t.lieu.confirmYes}</button>
        </div>
      </Modal>,
    );
  });
}

/**
 * The signal of a component's unmount, read when a question is asked (a fresh one per mount: StrictMode mounts, unmounts and
 * mounts again): `const signal = useUnmountSignal(); … askConfirm(t, message, { signal: signal() })`.
 */
export function useUnmountSignal(): () => AbortSignal {
  const unmounted = useRef(new AbortController());
  useEffect(() => {
    unmounted.current = new AbortController();
    const controller = unmounted.current;
    return () => controller.abort();
  }, []);
  return useCallback(() => unmounted.current.signal, []);
}

/**
 * `askConfirm` bound to the interface's language, for a component: `const ask = useAsk(); … await ask(message)`. The question
 * closes, answering false, when the component unmounts (an editor closed under it, its page left).
 */
export function useAsk(): (message: string, options?: Omit<AskOptions, "signal">) => Promise<boolean> {
  const t = useT();
  const signal = useUnmountSignal();
  return useCallback((message, options) => askConfirm(t, message, { ...options, signal: signal() }), [t, signal]);
}

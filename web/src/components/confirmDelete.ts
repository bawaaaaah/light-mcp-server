import { ApiError, cmd } from "../api";
import type { Texts } from "../i18n";
import { quoted, beforeMark } from "../typography";
import { askConfirm } from "./AskConfirm";

/**
 * Deletes a look, a group, a channel fader, a canvas, a fixture, an intention, a 3D target, a named position or a stage zone after asking. When
 * something still uses it (a fader's DCA, a mapping, a dashboard, a look on a canvas, a song naming an
 * intention…: show.references, read at the moment of asking), the question says where first, and the
 * delete is forced only on that informed yes. `shared`: a warning put first (a fixture of a venue
 * shared with other shows), which makes the delete forced on the yes too. When the server refuses a
 * delete it could force (`detail.force`: a fixture whose venue's other shows cannot be checked, an
 * intention of the personal library other shows still name), it asks again with what went wrong, and
 * forces on that second yes. Resolves to whether it was deleted.
 */
const DELETE_COMMAND = { look: "look.delete", group: "group.delete", fader: "fader.delete", canvas: "venue.canvas.delete", fixture: "venue.fixture.delete", intention: "intention.delete", target: "target.delete", position: "position.preset.delete", zone: "stage.zone.delete", colour: "colour.preset.delete" } as const;

/** The words of the questions, when deleting is not what the command does (an intention masked, not deleted). */
export interface DeleteWording {
  /** The question when nothing uses it. */
  plain?: string;
  /** After the name, when something uses it (« est encore utilisée : »). */
  usedBy?: string;
  /** The question after the list of uses. */
  anyway?: string;
  /** The question after a refusal the server could force. */
  forced?: string;
}

/** `signal`: aborted when the editor that asked is unmounted, the question then closes and nothing is deleted. `onDeleted`: what the delete command answered (a zone's forced delete warns that what named it now names nothing). */
export async function confirmDelete(kind: keyof typeof DELETE_COMMAND, id: string, name: string, t: Texts, shared?: string, words: DeleteWording = {}, onDeleted?: (result: unknown) => void, signal?: AbortSignal): Promise<boolean> {
  const { uses } = await cmd<{ uses: string[] }>("show.references", { kind, id });
  const question = uses.length ? `${quoted(t, name)} ${words.usedBy ?? t.usedBy}\n\n• ${uses.join("\n• ")}\n\n${words.anyway ?? t.deleteAnyway}` : (words.plain ?? `${t.delete} ${quoted(t, name)}${beforeMark(t)}?`);
  if (!(await askConfirm(t, shared ? `${shared}\n\n${question}` : question, { danger: true, yes: t.delete, signal }))) return false;
  try {
    // awaited apart: `onDeleted?.(await …)` would skip the delete itself when there is no callback
    const result = await cmd(DELETE_COMMAND[kind], { id, force: uses.length > 0 || Boolean(shared) });
    onDeleted?.(result);
  } catch (e) {
    if (!(e instanceof ApiError && e.detail?.force)) throw e;
    const reason = typeof e.detail.reason === "string" ? e.detail.reason : e.message;
    if (!(await askConfirm(t, `${reason}\n\n${words.forced ?? t.deleteUnchecked}`, { danger: true, yes: t.delete, signal }))) return false;
    const result = await cmd(DELETE_COMMAND[kind], { id, force: true });
    onDeleted?.(result);
  }
  return true;
}

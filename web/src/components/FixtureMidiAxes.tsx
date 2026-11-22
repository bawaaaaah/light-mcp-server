import { useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useShowGeneration } from "../app-context";
import { useT } from "../i18n-context";
import { POSITION_AXES, build, newMapping, positionAxisOf, type MappingDraft, type PositionAxis } from "../mappingActions";
import { MappingEditor } from "./MappingEditor";
import { Modal } from "./Modal";

/** Opens the regular mapping editor with one axis of this fixture selected. */
export function FixtureMidiAxes({ fixture, onError }: { fixture: { id: string; name: string }; onError: (message: string) => void }): ReactElement {
  const t = useT();
  const generation = useShowGeneration();
  const [pending, setPending] = useState(false);
  const [edit, setEdit] = useState<{ mapping: MappingDraft; existing: string[]; label: string; generation: string }>();
  const close = () => setEdit(undefined);
  const open = (axis: PositionAxis) => {
    if (pending || !generation) return;
    setPending(true);
    const label = `${fixture.name} · ${t.positionMidi[axis]}`;
    void cmd<MappingDraft[]>("midi.mapping.list", {}, { showGeneration: generation }).then((mappings) => {
      const current = mappings.find((candidate) => {
        const target = positionAxisOf(candidate);
        return target?.action === axis && target.target === fixture.id;
      });
      const mapping = current ?? build({ ...newMapping(), label, input: { type: "cc", channel: 1, number: 0 } }, axis, fixture.id);
      setEdit({ mapping, existing: mappings.map((m) => m.id), label, generation });
    }, (e: Error) => onError(e.message)).finally(() => setPending(false));
  };

  return (
    <div className="row position-midi">
      {POSITION_AXES.map((axis) => (
        <button key={axis} type="button" className="ghost" aria-disabled={pending || !generation} onClick={() => open(axis)}>
          {t.positionMidi[axis]}
        </button>
      ))}
      {edit && edit.generation === generation && (
        <Modal className="narrow" label={edit.label} onClose={close}>
          <MappingEditor openedGeneration={edit.generation} initial={edit.mapping} existing={edit.existing} onClose={close} />
        </Modal>
      )}
    </div>
  );
}

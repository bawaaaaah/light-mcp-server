import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import type { CorrectionTarget, DefinitionCorrectionTargets, GuardedCorrectionResult } from "../../../src/plugins/light/commands/definition-corrections";
import type { QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands";
import { ApiError, cmd, type VenueCorrectionCommand } from "../api";
import { useDomainEvents } from "../hooks/useTopic";
import { useT } from "../i18n-context";
import { DmxDependenciesEditor } from "./DmxDependenciesEditor";
import { DmxFadeRangesEditor } from "./DmxFadeRangesEditor";
import { FixtureHeads } from "./FixtureHeads";
import { TracksEntry } from "./TracksEditor";
import { WheelEntry } from "./WheelEditor";

type LibrarySource = Extract<QxfEditSource, { kind: "library" }>;
type Targets = DefinitionCorrectionTargets & { file: string };

function CorrectionPanels({ target, onError }: { target: CorrectionTarget; onError: (cause: Error) => void }): ReactElement {
  const t = useT().definitionEditor;
  const [saved, setSaved] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const commands = useMemo(() => {
    // Each panel edits a different part of the overrides, and a queued edit follows its own last write.
    const forPanel = (read: string): VenueCorrectionCommand => {
      let settingsVersion: string | undefined;
      return async function guarded<T>(name: string, args: object): Promise<T> {
        if (name !== read && mounted.current) setSaved(false);
        try {
          const result = await cmd<GuardedCorrectionResult<T>>(name, { ...args, correctionTarget: { ...target, settingsVersion } });
          settingsVersion = result.settingsVersion;
          return result.value;
        } catch (cause) {
          const stale = cause instanceof ApiError && cause.detail?.staleCorrection;
          if (mounted.current && cause instanceof Error && (name === read || stale)) onError(cause);
          throw cause;
        }
      };
    };
    return {
      wheel: forPanel("venue.wheel.get"),
      heads: forPanel("venue.fixture.heads"),
      tracks: forPanel("venue.tracks.get"),
      fadeRanges: forPanel("venue.fixture.fadeRanges.get"),
      dependencies: forPanel("venue.fixture.dependencies.get"),
    };
  }, [target, onError]);
  const onSaved = () => setSaved(true);
  return (
    <div className="qxf-correction-panels">
      <WheelEntry fixtureId={target.fixture} onSaved={onSaved} command={commands.wheel} />
      <FixtureHeads fixture={target.fixture} onSaved={onSaved} command={commands.heads} />
      <TracksEntry fixtureId={target.fixture} onSaved={onSaved} command={commands.tracks} />
      <DmxFadeRangesEditor fixture={target.fixture} command={commands.fadeRanges} onSaved={onSaved} />
      <DmxDependenciesEditor fixture={target.fixture} command={commands.dependencies} onSaved={onSaved} />
      {saved && <p role="status">{t.correctionSaved}</p>}
    </div>
  );
}

export function DefinitionVenueCorrections({ source, version, dirty, onStaleSource }: {
  source: LibrarySource; version: string; dirty: boolean; onStaleSource: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.definitionEditor;
  const [{ targets, selected, changed }, setInventory] = useState<{
    targets: Targets | undefined; selected: CorrectionTarget | undefined; changed: boolean;
  }>({ targets: undefined, selected: undefined, changed: false });
  const [error, setError] = useState("");
  const absenceHint = useId();
  const isAbsent = selected && targets?.fixtures.some(item => item.id === selected.fixture && item.absent);
  const chooser = useRef<HTMLSelectElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!selected && (changed || error) && document.activeElement === document.body) (chooser.current ?? refreshButton.current)?.focus();
  }, [selected, changed, error]);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++request.current;
    try {
      const next = await cmd<Targets>("library.edit.fixtures", { source, version });
      if (current !== request.current) return;
      setInventory((previous) => previous.selected && previous.selected.version !== next.version
        ? { targets: next, selected: undefined, changed: true }
        : { ...previous, targets: next });
    } catch (cause) {
      if (current !== request.current) return;
      setInventory({ targets: undefined, selected: undefined, changed: false });
      if (cause instanceof ApiError && (cause.detail?.stale || cause.detail?.unknown === "definition")) onStaleSource();
      else setError((cause as Error).message);
    }
  }, [source, version, onStaleSource]);
  useEffect(() => {
    const sequence = request;
    void refresh();
    return () => { ++sequence.current; };
  }, [refresh]);
  useDomainEvents(["definitions", "patch", "show"], () => void refresh());
  const panelError = useCallback((cause: Error) => {
    setError(cause.message);
    if (cause instanceof ApiError && cause.detail?.staleCorrection) {
      setInventory((previous) => ({ ...previous, selected: undefined, changed: false }));
      void refresh();
    }
  }, [refresh]);
  const select = (id: string) => {
    setError("");
    setInventory((previous) => ({ ...previous, changed: false, selected: id && targets ? { fixture: id, version: targets.version } : undefined }));
  };
  return (
    <div className="qxf-corrections">
      <h3>{t.corrections}</h3>
      <p>{t.correctionHelp}</p>
      {targets && <p className="hint">{source.action === "copy" ? t.correctionCopy : t.correctionFile} <strong>{targets.file}</strong></p>}
      {dirty && <p className="hint">{t.correctionDirty}</p>}
      {targets && targets.fixtures.length > 0 && (
        <label className="field qxf-correction-fixture">
          <span>{t.correctionFixture}</span>
          <select ref={chooser} aria-describedby={isAbsent ? absenceHint : undefined} value={selected?.fixture ?? ""} onChange={(event) => select(event.target.value)}>
            <option value="">{t.correctionChoose}</option>
            {targets.fixtures.map((fixture) => <option key={fixture.id} value={fixture.id}>
              {fixture.name} · {fixture.mode} · U{fixture.universe}/{fixture.address}{fixture.absent && ` · ${t.correctionAbsent}`}
            </option>)}
          </select>
        </label>
      )}
      {isAbsent && <p id={absenceHint} className="hint" role="status">{t.correctionAbsentSelected}</p>}
      {changed && <p role="status">{t.correctionChanged}</p>}
      {targets?.fixtures.length === 0 && <p className="hint" role="status">{t.correctionNone}</p>}
      {!targets && !error && <p className="hint" role="status">{texts.loading}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <button ref={refreshButton} type="button" className="ghost" onClick={() => { select(""); void refresh(); }}>{t.correctionRefresh}</button>
      {selected && <CorrectionPanels key={selected.fixture} target={selected} onError={panelError} />}
    </div>
  );
}

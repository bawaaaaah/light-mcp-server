import { CC_ENCODINGS, isRelativeCc, type CcEncoding } from "../../../src/plugins/light/midi/relative-cc.js";
import { isPositionControl } from "../../../src/plugins/light/midi/position-axis.js";
/**
 * MIDI mapping editor (docs/specs/midi.md): input (note, CC, program change, pitch bend; channel, number) with
 * « Apprendre » (the next message received), mode, and the action — start a look, a DCA level,
 * a flash, a song section, a rule program, the transport, panic or blackout. Saved with `midi.mapping.put`.
 */
import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useShowGeneration } from "../app-context";
import { useT } from "../i18n-context";
import { slug, uniqueId } from "../util";
import { ACTIONS, MIDI_TYPES, NO_PROGRAM, answersEveryValue, bendThreshold, build, ignoreRepeatsApplies, isLevelAction, isPositionAxis, wheelRangeOf, withWheelRange, type WheelRange, actionOf, colourGroupOf, keptOf, mappingEditorChanged, newMapping, positionAxisOf, withInputType, type Action, type KeptInput, type LearntInput, type MappingDraft, type MidiType } from "../mappingActions";
import { useColourPresets } from "../hooks/useColourPresets";
import { EditorActions } from "./EditorActions";
import { fill } from "../intentions";
import { beforeMark, quoted } from "../typography";
import "../mapping-editor.css";
import { useAsk } from "./AskConfirm";
import { useDraftGuard } from "../hooks/useDraftGuard";

export { actionOf, build, newMapping, type Action, type LearntInput, type MappingDraft } from "../mappingActions";

interface Named {
  id: string;
  name: string;
  title?: string;
  sections?: { id: string; name: string }[];
}

export function MappingEditor({ initial, existing, onClose, openedGeneration }: { initial: MappingDraft; existing: string[]; onClose: () => void; openedGeneration?: string }): ReactElement {
  const t = useT();
  const ask = useAsk();
  const generation = useShowGeneration();
  const [enteredGeneration] = useState(openedGeneration ?? generation);
  const scope = enteredGeneration ? { showGeneration: enteredGeneration } : undefined;
  const customPosition = isPositionControl(initial.on.command) && !positionAxisOf(initial);
  const [m, setM] = useState<MappingDraft>(initial);
  const [{ action, target }, setAction] = useState(actionOf(initial));
  const [looks, setLooks] = useState<Named[]>([]);
  const [groups, setGroups] = useState<Named[]>([]);
  const [songs, setSongs] = useState<Named[]>([]);
  const [faders, setFaders] = useState<Named[]>([]);
  const [programs, setPrograms] = useState<Named[]>([]);
  const [snapshots, setSnapshots] = useState<Named[]>([]);
  const [positions, setPositions] = useState<Named[]>([]);
  const [heads, setHeads] = useState<Named[]>([]);
  const positionAxis = isPositionAxis(action);
  const encoding = m.input.encoding ?? "absolute";
  const relative = positionAxis && isRelativeCc(encoding);
  const [stepPercent, setStepPercent] = useState(() => initial.scale?.step === undefined ? "" : String(initial.scale.step * 100));
  // If an existing axis is converted into another action, it still belongs to the show where it was opened.
  const axisScoped = positionAxis || Boolean(positionAxisOf(initial));
  const stale = axisScoped && (!scope || enteredGeneration !== generation);
  // a saved colour (T41) and the group it colours ("" = every fixture)
  const { presets: colours, loaded: coloursLoaded } = useColourPresets();
  const [colourGroup, setColourGroup] = useState(() => colourGroupOf(initial));
  const [learning, setLearning] = useState(false);
  const [error, setError] = useState("");
  /** The number, threshold and feedback before a pitch bend was chosen: they come back with another type. */
  const [kept, setKept] = useState<KeptInput>(() => (initial.input.type === "pitchbend" ? { number: initial.input.number, threshold: 0, feedback: newMapping().feedback, inMin: 0 } : keptOf(initial)));
  /** What a pitch bend chosen now takes away (from the current draft), or what it took (the draft is one). */
  const keptNow = (): KeptInput => (m.input.type === "pitchbend" ? kept : keptOf(m));
  const setNumber = (number: number) => {
    setM({ ...m, input: { ...m.input, number } });
    setKept({ ...kept, number });
  };
  const bendHintId = useId();
  const positionFeedbackHintId = useId();
  const rangeHintId = useId();
  const bendLevelId = useId();
  const repeatsHintId = useId();
  /** A wheel to a level: its upper half by default; a mapping saved that way (or by hand) reads back as it plays. */
  /** A wheel's button threshold, kept while a level action (threshold 0) is chosen. */
  const [buttonThreshold, setButtonThreshold] = useState<number | undefined>(undefined);
  const [range, setRange] = useState<WheelRange>(() => (initial.input.type === "pitchbend" && initial.levelArg ? wheelRangeOf(initial) : "upper"));

  // what the draft was when the editor opened: « Fermer », back and Escape ask only once it differs (docs/specs/ui-dashboards.md,
  // « Fermeture et brouillon »); a typed step not yet read counts, a mapping read back as it plays does not
  const draftNow = { m, action, target, colourGroup, stepPercent, range };
  const opened = useRef(draftNow);
  /** The listening under way (midi.learn), to stop: by its button, Escape, « Fermer » and back. */
  const listening = useRef<AbortController | null>(null);
  const stopListening = () => listening.current?.abort();
  // a draft gone stale (its show is not the one open) can no longer be saved: nothing to lose
  const { requestClose, saving, track } = useDraftGuard({ changed: () => !stale && mappingEditorChanged(draftNow, opened.current), message: t.draftGuard.mapping, close: onClose, beforeClose: stopListening });
  // a save under way, or the listening: nothing of the draft can change under them
  const locked = learning || saving;
  useEffect(() => stopListening, []);
  // Escape while listening stops the listening and nothing else: the editor stays (a second Escape is the editor's)
  useEffect(() => {
    if (!learning) return;
    const stop = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) stopListening();
    };
    document.addEventListener("keydown", stop, true);
    return () => document.removeEventListener("keydown", stop, true);
  }, [learning]);

  useEffect(() => {
    void cmd<Named[]>("look.list", { brief: true }).then(setLooks);
    void cmd<Named[]>("group.list").then(setGroups);
    void cmd<Named[]>("song.list").then(setSongs);
    void cmd<Named[]>("fader.list").then(setFaders);
    void cmd<{ programs: Named[] }>("program.list").then((r) => setPrograms(r.programs));
    void cmd<Named[]>("snapshot.list").then(setSnapshots, () => undefined);
    void cmd<Named[]>("position.preset.list").then(setPositions, () => undefined);
  }, []);

  useEffect(() => {
    if (!positionAxis || !enteredGeneration || enteredGeneration !== generation) return;
    void cmd<(Named & { movable?: boolean; absent?: boolean })[]>("venue.fixture.list", {}, { showGeneration: enteredGeneration })
      .then((rows) => setHeads(rows.filter((row) => row.movable && !row.absent)))
      .catch((e: Error) => setError(e.message));
  }, [enteredGeneration, generation, positionAxis]);

  const targets: Named[] =
    action === "look" ? looks : action === "dca" || action === "flash" || action === "freeze" ? groups : action === "fader" ? faders : action === "program" ? [...programs, { id: NO_PROGRAM, name: t.noProgram }] : action === "snapshot" ? snapshots : action === "position" ? positions : positionAxis ? heads : action === "colour" ? colours.map((c) => ({ id: c.id, name: `${c.name} (${c.origin === "personal" ? t.colours.originPersonal : t.colours.originShow})` })) : action === "section" ? songs.flatMap((s) => (s.sections ?? []).map((x) => ({ id: `${s.id}/${x.id}`, name: `${s.title ?? s.name} · ${x.name}` }))) : [];
  const learn = () => {
    if (stale) return;
    setLearning(true);
    setError("");
    const stopper = new AbortController();
    listening.current = stopper;
    void cmd<{ input: LearntInput }>("midi.learn", { timeoutMs: 15000, ...(positionAxis ? { inputType: "cc" } : {}) }, { ...(axisScoped ? scope : {}), signal: stopper.signal })
      // learnt from any controller; a DJ's command (OS2L) keeps its port: only it plays that mapping, no LED to light (nor
      // for a pitch bend's wheel)
      .then((r) => {
        if (positionAxis) {
          setM({ ...m, input: { ...r.input, exactPort: true, encoding: m.input.encoding } });
          return;
        }
        // the type first (a pad after a wheel gets its threshold and feedback back), then what was heard
        const k = keptNow();
        setKept(k);
        const typed = withInputType(m, r.input.type, action, k);
        setM({ ...typed, input: { ...r.input, port: r.input.port === "OS2L" ? "OS2L" : undefined }, feedback: r.input.port === "OS2L" || r.input.type === "pitchbend" ? "none" : r.input.type === "cc" ? "cc" : typed.feedback });
      })
      // a listening stopped by the person (its button, Escape, a way out) is no error
      .catch((e: Error) => (stopper.signal.aborted ? undefined : setError(e.message)))
      .finally(() => {
        if (listening.current === stopper) listening.current = null;
        setLearning(false);
      });
  };
  const save = (): Promise<void> | undefined => {
    if (stale) return undefined;
    // a freeze without a group is every head: its target is optional
    if ((targets.length || positionAxis) && !target && action !== "freeze") return void setError(t.targetRequired);
    const label = m.label || targets.find((x) => x.id === target)?.name || t.mappingActions[action];
    const step = relative && stepPercent ? Number(stepPercent) / 100 : undefined;
    if (step !== undefined && !(step > 0 && step <= 1)) return void setError(t.positionMidi.stepError);
    const draft = relative ? { ...m, scale: { step } } : m;
    const built = build({ ...draft, label }, action, target, colourGroup);
    // a wheel to a level follows the whole wheel from 0: a threshold (an older mapping's 64) would jump at the centre
    const full = bend && isLevelAction(action) ? { ...withWheelRange(built, range), threshold: 0 } : built;
    const id = initial.id || uniqueId(slug(`${m.input.type}-${m.input.number}-${label}`, "mapping"), existing);
    return cmd("midi.mapping.put", { mapping: { ...full, id } }, axisScoped ? scope : undefined)
      .then(onClose)
      .catch((e: Error) => setError(e.message));
  };

  const dj = !positionAxis && m.input.port === "OS2L";
  const port = m.input.port !== "OS2L" ? m.input.port : undefined;
  const bend = !positionAxis && !dj && m.input.type === "pitchbend";
  /** A wheel to a level: it follows the wheel from 0, with no threshold. */
  const bendLevel = bend && isLevelAction(action);
  const setType = (type: MidiType) => {
    const k = keptNow();
    setKept(k);
    setM(withInputType(m, type, action, k));
  };
  /** Another action: a wheel's threshold follows it (a button above the rest, a level from 0). */
  const chooseAction = (next: Action) => {
    setAction({ action: next, target: "" });
    if (isPositionAxis(next)) {
      setM(withInputType(m, "cc", next, keptNow()));
      return;
    }
    if (!bend) return;
    // a button's threshold put aside while a level (from 0) is chosen, and given back with a button again
    if (!isLevelAction(action) && isLevelAction(next)) setButtonThreshold(m.threshold);
    setM({ ...m, threshold: bendThreshold(isLevelAction(action) ? buttonThreshold : m.threshold, next) });
  };
  // a level action plays its own way, a CC included (its value is the level: a toggle would flicker);
  // a flash too, except from a CC, where a button may still toggle or hold it
  // a named position is recalled at each press (T32): always « Déclencher »
  const modeLocked = isLevelAction(action) || (action === "flash" && !answersEveryValue(m.input.type)) || action === "position" || action === "colour";
  if (customPosition || stale) {
    return (
      <section className="mapping-editor look-editor">
        <h2>{initial.id ? `${t.editLook} · ${initial.label}` : t.newMapping}</h2>
        <p role="status">{customPosition ? t.positionMidi.custom : t.positionMidi.stale}</p>
        <button className="ghost" onClick={requestClose}>{t.close}</button>
      </section>
    );
  }
  return (
    <section className="mapping-editor look-editor">
      <h2>{initial.id ? `${t.editLook} · ${initial.label}` : t.newMapping}</h2>
      <fieldset className="mapping-group" disabled={saving}>
        <legend>{t.midiInputSection}</legend>
        <div className="mapping-grid">
          {/* a controller (any watched input), or the DJ's numbered commands (OS2L), which only it plays */}
          <label className={positionAxis ? "field wide" : "field"}>
            <span>{t.mappingSource}</span>
            <select
              aria-label={t.mappingSource}
              disabled={learning}
              value={dj ? "os2l" : port ? "named" : ""}
              onChange={(e) => setM(e.target.value === "os2l" ? { ...m, input: { ...m.input, port: "OS2L", exactPort: undefined, type: "cc", channel: 1 }, feedback: "none" } : { ...m, input: { ...m.input, port: e.target.value === "named" ? port : undefined, exactPort: e.target.value === "named" ? m.input.exactPort : undefined } })}
            >
              <option value="">{t.sourceController}</option>
              {port && <option value="named">{port}</option>}
              {!positionAxis && <option value="os2l">DJ (OS2L)</option>}
            </select>
          </label>
          {!dj && (
            <>
              {!positionAxis && (
                <label className="field">
                  <span>{t.midiType}</span>
                  <select disabled={learning} value={m.input.type} onChange={(e) => setType(e.target.value as MidiType)} aria-describedby={bend ? bendHintId : undefined}>
                    {MIDI_TYPES.map((x) => (
                      <option key={x} value={x}>
                        {t.midiTypes[x]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="field">
                <span>{t.midiChannel}</span>
                <input type="number" disabled={learning} min={1} max={16} value={m.input.channel} onChange={(e) => setM({ ...m, input: { ...m.input, channel: Number(e.target.value) } })} />
              </label>
            </>
          )}
          {/* a pitch bend is the channel's wheel: it has no number */}
          {!bend && (
            <label className="field">
              <span>{dj ? t.djCommandNumber : positionAxis ? t.positionMidi.number : t.midiNumber}</span>
              <input type="number" disabled={learning} min={0} max={127} value={m.input.number} onChange={(e) => setNumber(Number(e.target.value))} />
            </label>
          )}
          <button className="learn" onClick={learning ? stopListening : learn} disabled={saving}>
            {learning ? t.stopListening : t.learn}
          </button>
        </div>
        {positionAxis ? <p className="hint" role="status">{learning ? t.positionMidi.listening : relative ? t.positionMidi.relativeHint : t.positionMidi.hint}</p> : learning && <p className="hint" role="status">{t.learning}</p>}
        {bend && (
          <p className="hint" id={bendHintId}>
            {t.pitchbendHint}
          </p>
        )}
      </fieldset>
      {positionAxis && (
        <fieldset className="mapping-group position-response" disabled={locked}>
          <legend>{t.positionMidi.response}</legend>
          <div className="mapping-grid">
            <label className="field wide">
              <span>{t.positionMidi.encoding}</span>
              <select value={encoding} onChange={(e) => {
                setM({ ...m, input: { ...m.input, encoding: e.target.value as CcEncoding } });
                setError("");
              }}>
                {CC_ENCODINGS.map((item) => <option key={item} value={item}>{t.positionMidi.encodings[item]}</option>)}
              </select>
            </label>
            {relative && (
              <label className="field">
                <span>{t.positionMidi.step}</span>
                <input aria-describedby={bendLevelId} type="number" min={0} max={100} step="any" value={stepPercent} onChange={(e) => setStepPercent(e.target.value)} />
              </label>
            )}
          </div>
          {relative && <p className="hint" id={bendLevelId}>{t.positionMidi.stepHint}</p>}
        </fieldset>
      )}
      {!positionAxis && (
        <fieldset className="mapping-group" disabled={locked}>
          <legend>{t.midiPlaySection}</legend>
          <div className="mapping-grid">
            <label className="field wide">
              <span>{t.mode}</span>
              <select value={action === "position" || action === "colour" ? "trigger" : m.mode} onChange={(e) => setM({ ...m, mode: e.target.value as MappingDraft["mode"] })} disabled={modeLocked}>
                {(["trigger", "latch", "momentary", "toggle"] as const).map((x) => (
                  <option key={x} value={x}>
                    {t.modes[x]}
                  </option>
                ))}
              </select>
            </label>
            {/* a CC's value or a note's velocity; a program change has none */}
            {m.input.type !== "programchange" && (
              <label className="field" title={t.thresholdHelp}>
                <span>{t.threshold}</span>
                {/* a wheel to a level is saved with no threshold: shown as it will be, not to be typed */}
                <input
                  type="number"
                  min={0}
                  max={126}
                  step={1}
                  value={bendLevel ? 0 : (m.threshold ?? 0)}
                  readOnly={bendLevel}
                  aria-describedby={bendLevel ? bendLevelId : undefined}
                  onChange={(e) => setM({ ...m, threshold: Math.min(126, Math.max(0, Math.round(Number(e.target.value)) || 0)) })}
                />
              </label>
            )}
          </div>
          {bendLevel && (
            <p className="hint" id={bendLevelId}>
              {t.wheelLevelThreshold}
            </p>
          )}
          {/* what the chosen mode does, so the choice reads without the docs; a level action follows its control */}
          <p className="hint">{action === "position" ? t.positions.modeLockedHint : action === "colour" ? t.colours.modeHint : modeLocked ? t.modeLockedHint : action === "freeze" && m.mode === "trigger" ? t.motionLock.midiTriggerHint : t.modeHints[m.mode]}</p>
          {m.input.type !== "programchange" && <p className="hint">{t.thresholdHelp}</p>}
          {/* a CC button in « toggle » or « trigger »: one press its controller (or Live) sends twice can count once */}
          {ignoreRepeatsApplies(build(m, action, target, colourGroup)) && (
            <>
              <label className="row">
                <input type="checkbox" checked={m.ignoreRepeats ?? false} aria-describedby={repeatsHintId} onChange={(e) => setM({ ...m, ignoreRepeats: e.target.checked || undefined })} /> {t.ignoreRepeats}
              </label>
              <small className="hint" id={repeatsHintId}>
                {t.ignoreRepeatsHelp}
              </small>
            </>
          )}
        </fieldset>
      )}
      <fieldset className="mapping-group" disabled={locked}>
        <legend>{t.midiDoSection}</legend>
        <div className="mapping-grid">
          <label className="field wide">
            <span>{t.action}</span>
            <select value={action} onChange={(e) => chooseAction(e.target.value as Action)}>
              {ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {t.mappingActions[a]}
                </option>
              ))}
            </select>
          </label>
          {(positionAxis || targets.length > 0) && (
            <label className="field wide">
              <span>{t.target}</span>
              <select aria-label={t.target} value={target} onChange={(e) => setAction({ action, target: e.target.value })}>
                <option value="">{action === "freeze" ? t.motionLock.allHeads : "—"}</option>
                {positionAxis && target && !heads.some((h) => h.id === target) && <option value={target}>{target}</option>}
                {targets.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {action === "colour" && target && coloursLoaded && !colours.some((c) => c.id === target) && (
            <p className="warn wide" role="status">
              {t.colours.mappingDeleted}
            </p>
          )}
          {/* a wheel to a level: its upper half (the rest is 0 %) or its whole travel (the rest is 50 %) */}
          {bend && isLevelAction(action) && (
            <label className="field wide">
              <span>{t.wheelRange}</span>
              <select aria-describedby={rangeHintId} value={range} onChange={(e) => setRange(e.target.value as WheelRange)}>
                <option value="upper">{t.wheelRanges.upper}</option>
                <option value="full">{t.wheelRanges.full}</option>
                {range === "custom" && <option value="custom">{fill(t.wheelRanges.custom, { n: m.scale?.inMin ?? 0 })}</option>}
              </select>
            </label>
          )}
          {action === "colour" && (
            <label className="field wide">
              <span>{t.colours.mappingGroup}</span>
              <select aria-label={t.colours.mappingGroup} value={colourGroup} onChange={(e) => setColourGroup(e.target.value)}>
                <option value="">{t.colours.widgetAll}</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {bend && isLevelAction(action) && (
          <p className="hint" id={rangeHintId}>
            {t.wheelRangeHint}
          </p>
        )}
      </fieldset>
      <fieldset className="mapping-group" disabled={locked}>
        <legend>{positionAxis ? t.settings : t.midiMoreSection}</legend>
        <div className="mapping-grid">
          <label className="field wide">
            <span>{t.labelText}</span>
            <input placeholder={t.optional} value={m.label} onChange={(e) => setM({ ...m, label: e.target.value })} />
          </label>
          <label className={positionAxis ? "field wide" : "field"}>
            <span>{t.feedbackLabel}</span>
            {positionAxis ? (
              <select aria-describedby={positionFeedbackHintId} value={m.feedback === "position-cc" ? m.feedback : "none"} onChange={(e) => setM({ ...m, feedback: e.target.value === "position-cc" ? "position-cc" : "none" })}>
                <option value="none">—</option>
                <option value="position-cc">{t.positionMidi.feedback}</option>
              </select>
            ) : (
              <select value={m.feedback === "position-cc" ? "none" : m.feedback} onChange={(e) => setM({ ...m, feedback: e.target.value as MappingDraft["feedback"] })}>
                <option value="note">note</option>
                <option value="cc">CC</option>
                <option value="none">—</option>
              </select>
            )}
          </label>
          {/* a pitch bend's hidden number is where its feedback goes: shown once a feedback is chosen */}
          {bend && m.feedback !== "none" && (
            <label className="field">
              <span>{t.feedbackNumber}</span>
              <input type="number" min={0} max={127} value={m.input.number} onChange={(e) => setNumber(Number(e.target.value))} />
            </label>
          )}
        </div>
        {positionAxis && <p className="hint" id={positionFeedbackHintId}>{t.positionMidi.feedbackHint}</p>}
      </fieldset>
      <EditorActions onSave={() => { const saved = save(); if (saved) void track(saved); }} saveDisabled={locked} alert={positionAxis} onClose={requestClose} closeDisabled={saving} deleteDisabled={locked} onDelete={initial.id ? () => void ask(`${t.delete} ${quoted(t, initial.label || initial.id)}${beforeMark(t)}?`, { danger: true, yes: t.delete }).then((yes) => (yes ? cmd("midi.mapping.delete", { id: initial.id }, axisScoped ? scope : undefined).then(onClose, (e: Error) => setError(e.message)) : undefined)) : undefined} error={error} onDismissError={() => setError("")} />
    </section>
  );
}

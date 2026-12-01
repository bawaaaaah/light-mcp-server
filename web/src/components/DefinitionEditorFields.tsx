import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { askConfirm, useUnmountSignal } from "./AskConfirm";
import { GoboArtworkFields, GoboArtworkPreview, type GoboImages, type UploadGobo } from "./GoboArtwork";
import type { QxfCapabilityDraft, QxfChannelDraft, QxfDraft, QxfModeDraft, QxfPhysicalDraft } from "../../../src/plugins/light/venue/qxf-draft";
import { invalidPhysicalValue, isPhysicalInteger, isSlotColour, moveDraftRow, physicalIntegerMax, rangeIssues, removeModeSlots, replaceDraftRow } from "../fixture-draft";
import { useT } from "../i18n-context";
import { capabilityTags } from "../../../src/plugins/light/venue/qxf-capabilities";
import { uniqueId } from "../util";
import { capabilityPresets, channelGroups, channelPresets, colours, ledComponents } from "../qxf-editor-options";

const optical = ["panMax", "tiltMax", "beamAngleMin", "beamAngle"] as const;
const mechanical = ["width", "height", "depth", "weight", "power"] as const;
const fineLedPresets = new Set(["Red", "Green", "Blue", "White"]);

export type NewId = (stem: string) => string;
const optional = (value: string): string | undefined => value === "" ? undefined : value;
const disconnect = (mode: QxfModeDraft, channel: string) =>
  removeModeSlots(mode, new Set(mode.channels.filter((slot) => slot.channel === channel).map(({ id }) => id)));

/** `labels`: what each suggestion means in the language of the interface (the value written stays the QLC+ name). */
export function DraftText({ label, value, suggestions, labels, onChange }: {
  label: string;
  value?: string;
  suggestions?: readonly string[];
  labels?: Readonly<Record<string, string>>;
  onChange: (value: string) => void;
}): ReactElement {
  const id = useId();
  return (
    <label className="field">
      <span>{label}</span>
      <input value={value ?? ""} list={suggestions ? id : undefined} onChange={(event) => onChange(event.target.value)} />
      {suggestions && <datalist id={id}>{suggestions.map((item) => <option key={item} value={item} label={labels?.[item]} />)}</datalist>}
    </label>
  );
}

export function PhysicalFields({ fields, inherited, onChange }: { fields: QxfPhysicalDraft; inherited?: QxfPhysicalDraft; onChange: (fields: QxfPhysicalDraft) => void }): ReactElement {
  const t = useT().definitionEditor;
  const id = useId();
  const min = fields.beamAngleMin ?? inherited?.beamAngleMin ?? 0;
  const max = fields.beamAngle ?? inherited?.beamAngle ?? 0;
  const invalidBeam = max > 0 && min > max;
  const inputs = (axes: readonly (keyof QxfPhysicalDraft)[]) => axes.map((axis) => {
    const value = fields[axis];
    const whole = isPhysicalInteger(axis);
    const invalid = value !== undefined && invalidPhysicalValue(axis, value);
    const invalidAngle = invalidBeam && (axis === "beamAngle" || axis === "beamAngleMin");
    const description = invalid ? `${id}-${axis}` : invalidAngle ? `${id}-beam` : undefined;
    return (
      <div key={axis}>
        <label className="field">
          <span>{t[axis]}</span>
          <input type="number" inputMode={whole ? "numeric" : "decimal"} min={0}
            max={whole ? physicalIntegerMax : undefined} step={whole ? 1 : "any"} value={value ?? ""}
            placeholder={inherited?.[axis]?.toString()} aria-invalid={invalid || invalidAngle || undefined}
            aria-describedby={description} onChange={(event) => {
              const number = event.target.valueAsNumber;
              onChange({ ...fields, [axis]: Number.isFinite(number) ? number : undefined });
            }} />
        </label>
        {invalid && <p className="error qxf-field-error" id={description}>
          {whole ? (value > physicalIntegerMax ? t.maxPhysical : t.integerPhysical) : t.nonnegativePhysical}
        </p>}
      </div>
    );
  });
  return (
    <div className="qxf-physical">
      <fieldset><legend>{t.motion}</legend><div className="qxf-fields">{inputs(optical)}</div></fieldset>
      {invalidBeam && <p className="warn" role="status" id={`${id}-beam`}>{t.invalidBeam}</p>}
      <fieldset><legend>{t.dimensions}</legend><div className="qxf-fields">{inputs(mechanical)}</div></fieldset>
    </div>
  );
}

function RowActions({ label, index, count, onMove, onRemove }: {
  label: string;
  index?: number;
  count?: number;
  onMove?: (direction: -1 | 1) => void;
  onRemove: () => void;
}): ReactElement {
  const t = useT().definitionEditor;
  const name = (action: string) => action.replace("{item}", () => label);
  return (
    <div className="qxf-row-actions">
      {onMove && index !== undefined && count !== undefined && <>
        <button type="button" className="ghost" aria-label={name(t.moveUp)} title={name(t.moveUp)} disabled={index === 0} onClick={() => onMove(-1)}>↑</button>
        <button type="button" className="ghost" aria-label={name(t.moveDown)} title={name(t.moveDown)} disabled={index + 1 >= count} onClick={() => onMove(1)}>↓</button>
      </>}
      <button type="button" className="ghost" aria-label={name(t.removeItem)} title={name(t.removeItem)} onClick={onRemove}>×</button>
    </div>
  );
}

function CapabilityFields({ cap, name, channelName, originalImage, images, uploadGobo, onChange, onRemove }: {
  cap: QxfCapabilityDraft;
  name: string;
  channelName: string;
  originalImage?: string | null;
  images: GoboImages;
  uploadGobo: UploadGobo;
  onChange: (next: QxfCapabilityDraft) => void;
  onRemove: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.definitionEditor;
  const tags = capabilityTags(cap.name, cap.preset, channelName);
  const patch = (fields: Partial<QxfCapabilityDraft>) => onChange({ ...cap, ...fields });
  const invalid = Boolean(cap.color && !isSlotColour(cap.color));
  const label = cap.name.trim() || name;
  return (
    <fieldset className="qxf-range">
      <legend>{label}</legend>
      <div className="qxf-range-fields">
        {(["min", "max"] as const).map((key) => (
          <label className="field" key={key}>
            <span>{key === "min" ? "Min" : "Max"}</span>
            <input type="number" inputMode="numeric" min={0} max={255} step={1} value={Number.isFinite(cap[key]) ? cap[key] : ""}
              onChange={(event) => patch({ [key]: event.target.valueAsNumber })} />
          </label>
        ))}
        <DraftText label={t.capabilityName} value={cap.name} onChange={(value) => patch({ name: value })} />
        <DraftText label={t.preset} value={cap.preset} suggestions={capabilityPresets} labels={texts.lieu.capabilityPresets} onChange={(value) => patch({ preset: optional(value) })} />
        <div className="qxf-colour-input">
          <label className="field">
            <span>{t.capabilityColour}</span>
            <input value={cap.color ?? ""} placeholder="#RRGGBB" aria-invalid={invalid || undefined} onChange={(event) => patch({ color: optional(event.target.value) })} />
          </label>
          <input type="color" className="qxf-swatch" aria-label={t.chooseColour} value={!invalid && cap.color ? cap.color : "#000000"} onChange={(event) => patch({ color: event.target.value })} />
        </div>
        <RowActions label={label} onRemove={onRemove} />
      </div>
      {tags.length > 0 && <p className="warn qxf-range-tags">{tags.map((tag) => texts.ruleTags[tag]).join(" · ")}</p>}
      <GoboArtworkFields name={label} reference={cap.image} original={originalImage} images={images} upload={uploadGobo}
        onChange={(image) => patch({ image })} />
    </fieldset>
  );
}

export function ChannelFields({ draft, original, images, uploadGobo, active, setActive, newId, onChange, locked = false }: {
  /** Consultation: the channel can be chosen, nothing can be changed. */
  locked?: boolean;
  draft: QxfDraft;
  original: readonly QxfChannelDraft[];
  images: GoboImages;
  uploadGobo: UploadGobo;
  active: string;
  setActive: (id: string) => void;
  newId: NewId;
  onChange: (next: QxfDraft) => void;
}): ReactElement {
  const texts = useT();
  const unmounted = useUnmountSignal();
  const t = texts.definitionEditor;
  const rows = draft.channels;
  const channel = rows.find(({ id }) => id === active) ?? rows[0];
  const originalCapabilities = original.find(({ id }) => id === channel?.id)?.capabilities;
  const index = channel ? rows.indexOf(channel) : -1;
  const mountedName = useRef<HTMLDivElement>(null);
  const focusNew = useRef(false);
  useEffect(() => {
    if (!focusNew.current) return;
    focusNew.current = false;
    mountedName.current?.querySelector("input")?.focus();
  }, [active]);
  const add = () => {
    const id = newId("channel");
    const name = uniqueId(t.channel, rows.map((item) => item.name));
    onChange({ ...draft, channels: rows.concat({ id, name, capabilities: [] }) });
    focusNew.current = true;
    setActive(id);
  };
  const update = (item: QxfChannelDraft) => onChange({ ...draft, channels: replaceDraftRow(rows, item) });
  const updateCap = (next: QxfCapabilityDraft) => {
    if (channel) update({ ...channel, capabilities: replaceDraftRow(channel.capabilities, next) });
  };
  const addCap = () => {
    if (!channel) return;
    const nextMin = rangeIssues(channel).missing[0]?.split("–")[0];
    const min = channel.capabilities.length ? Number(nextMin ?? 255) : 0;
    const max = channel.capabilities.length ? min : 255;
    update({ ...channel, capabilities: channel.capabilities.concat({ id: newId("range"), min, max, name: "" }) });
  };
  const inModes = channel ? draft.modes.filter((mode) => mode.channels.some((slot) => slot.channel === channel.id)) : [];
  const unused = rows.filter((item) => !draft.modes.some((mode) => mode.channels.some((slot) => slot.channel === item.id)));
  const issues = channel ? rangeIssues(channel) : undefined;
  const emitterHint = useId();
  const emitter = channel && ledComponents.find((component) =>
    channel.preset === `Intensity${component}` ||
    (fineLedPresets.has(component) && channel.preset === `Intensity${component}Fine`) ||
    (!channel.preset && channel.group === "Intensity" && channel.colour === component),
  );
  return (
    <section className="qxf-workspace" aria-label={t.channels}>
      <aside className="qxf-workspace-list">
        <h3>{t.channels}</h3>
        {rows.length > 0 && (
          <label className="field">
            <span className="sr-only">{t.channel}</span>
            <select value={channel?.id ?? ""} onChange={(event) => setActive(event.target.value)}>
              {rows.map((item, position) => <option key={item.id} value={item.id}>{position + 1} · {item.name || t.unnamed}</option>)}
            </select>
          </label>
        )}
        {!locked && <button type="button" onClick={add}>{t.addChannel}</button>}
        {unused.length > 0 && draft.modes.length > 0 && <p className="hint">{t.unusedChannels}{texts.colon + " "}{unused.map((item) => item.name || t.unnamed).join(", ")}</p>}
      </aside>
      {channel ? (
        <fieldset className="qxf-workspace-main qxf-plain" disabled={locked}>
          <div className="qxf-section-head">
            <h3>{channel.name || t.channel}</h3>
            <RowActions label={channel.name || t.channel} index={index} count={rows.length}
              onMove={(step) => onChange({ ...draft, channels: moveDraftRow(rows, index, step) })}
              onRemove={() => void (async () => {
                if (inModes.length && !(await askConfirm(texts, t.attached.replace("{modes}", () => inModes.map((mode) => mode.name || t.unnamed).join(", ")), { signal: unmounted() }))) return;
                onChange({ ...draft, channels: rows.filter(({ id }) => id !== channel.id), modes: draft.modes.map((mode) => disconnect(mode, channel.id)) });
                setActive((rows[index + 1] ?? rows[index - 1])?.id ?? "");
              })()} />
          </div>
          <label className="field qxf-emitter">
            <span>{t.emitter}</span>
            <select value={emitter ?? ""} aria-describedby={emitterHint} onChange={(event) => {
              const component = ledComponents.find((item) => item === event.target.value);
              if (!component) return;
              const fine = channel.byte === 1 || channel.preset?.endsWith("Fine") === true;
              const finePreset = fine && fineLedPresets.has(component);
              update({ ...channel, group: "Intensity", byte: fine ? 1 : channel.byte,
                preset: `Intensity${component}${finePreset ? "Fine" : ""}`, colour: component });
            }}>
              <option value="" disabled>{t.emitterCustom}</option>
              {ledComponents.map((component) => <option key={component} value={component}>{t.emitters[component]}</option>)}
            </select>
            <small id={emitterHint} className="hint">{t.emitterHelp}</small>
          </label>
          <div className="qxf-fields">
            <div ref={mountedName}>
              <DraftText label={t.channelName} value={channel.name} onChange={(value) => update({ ...channel, name: value })} />
            </div>
            <DraftText label={t.channelGroup} value={channel.group} suggestions={channelGroups} labels={texts.lieu.channelGroups} onChange={(value) => update({ ...channel, group: optional(value) })} />
            <DraftText label={t.preset} value={channel.preset} suggestions={channelPresets} labels={texts.lieu.channelPresets} onChange={(value) => update({ ...channel, preset: optional(value) })} />
            <DraftText label={t.colour} value={channel.colour} suggestions={colours} onChange={(value) => update({ ...channel, colour: optional(value) })} />
            <label className="field">
              <span>{t.byte}</span>
              <select value={channel.byte ?? ""} onChange={(event) => {
                const value = event.target.value;
                update({ ...channel, byte: value === "0" ? 0 : value === "1" ? 1 : undefined });
              }}>
                <option value="">—</option>
                <option value="0">{t.byteCoarse}</option>
                <option value="1">{t.byteFine}</option>
              </select>
            </label>
          </div>
          <section className="qxf-subsection" aria-label={t.capabilities}>
            <h3>{t.capabilities}</h3>
            {!channel.capabilities.length && <p className="hint">{t.noCapabilities}</p>}
            {issues?.invalid && <p className="warn" role="status">{t.badRanges}</p>}
            {Boolean(issues?.missing.length) && <p className="hint">{t.gaps}{texts.colon + " "}{issues?.missing.join(", ")}</p>}
            <div className="qxf-ranges" key={channel.id}>
              {channel.capabilities.map((cap, position) => (
                <CapabilityFields key={cap.id} cap={cap} name={`#${position + 1}`} channelName={channel.name} onChange={updateCap}
                  originalImage={originalCapabilities?.find(({ id }) => id === cap.id)?.image} images={images} uploadGobo={uploadGobo}
                  onRemove={() => update({ ...channel, capabilities: channel.capabilities.filter(({ id }) => id !== cap.id) })} />
              ))}
            </div>
            <button type="button" onClick={addCap}>{t.addCapability}</button>
          </section>
        </fieldset>
      ) : <p className="hint qxf-empty">{t.noChannels}</p>}
    </section>
  );
}

export function ModeFields({ draft, sourceModes, images, active, setActive, newId, onChange, locked = false }: {
  /** Consultation: the mode can be chosen, nothing can be changed. */
  locked?: boolean;
  draft: QxfDraft;
  sourceModes: readonly QxfModeDraft[];
  images: GoboImages;
  active: string;
  setActive: (id: string) => void;
  newId: NewId;
  onChange: (next: QxfDraft) => void;
}): ReactElement {
  const t = useT().definitionEditor;
  const all = draft.modes;
  const mode = all.find(({ id }) => id === active) ?? all[0];
  const index = mode ? all.indexOf(mode) : -1;
  const nameFields = useRef<HTMLDivElement>(null);
  const focusNew = useRef(false);
  useEffect(() => {
    if (!focusNew.current) return;
    focusNew.current = false;
    nameFields.current?.querySelector("input")?.focus();
  }, [active]);
  const add = (from?: QxfModeDraft) => {
    const id = newId("mode");
    const suggested = from ? `${from.name} (${t.copyName})` : t.standardMode;
    const name = uniqueId(suggested, all.map((item) => item.name));
    const copyOf = from?.copyOf ?? (sourceModes.some((item) => item.id === from?.id) ? from?.id : undefined);
    const next = from ? { ...from, id, name, copyOf } : { id, name, channels: [], heads: [], physical: {} };
    onChange({ ...draft, modes: all.concat(next) });
    focusNew.current = true;
    setActive(id);
  };
  return (
    <section className="qxf-workspace" aria-label={t.modes}>
      <aside className="qxf-workspace-list">
        <h3>{t.modes}</h3>
        {mode && (
          <label className="field">
            <span className="sr-only">{t.modes}</span>
            <select value={mode.id} onChange={(event) => setActive(event.target.value)}>
              {all.map((item) => <option key={item.id} value={item.id}>{item.name || t.unnamed} · {item.channels.length} DMX</option>)}
            </select>
          </label>
        )}
        {!locked && <button type="button" onClick={() => add()}>{t.addMode}</button>}
        {mode && !locked && <button type="button" className="ghost" onClick={() => add(mode)}>{t.copyMode}</button>}
      </aside>
      {mode ? (
        <fieldset className="qxf-workspace-main qxf-plain" disabled={locked}>
          <div className="qxf-section-head">
            <h3>{mode.name || t.unnamed}</h3>
            <RowActions label={mode.name || t.unnamed} index={index} count={all.length}
              onMove={(step) => onChange({ ...draft, modes: moveDraftRow(all, index, step) })}
              onRemove={() => {
                onChange({ ...draft, modes: all.filter(({ id }) => id !== mode.id) });
                setActive((all[index + 1] ?? all[index - 1])?.id ?? "");
              }} />
          </div>
          <div ref={nameFields} className="qxf-mode-name">
            <DraftText label={t.modeName} value={mode.name} onChange={(value) => onChange({ ...draft, modes: replaceDraftRow(all, { ...mode, name: value }) })} />
          </div>
          <ModeLayoutFields key={mode.id} mode={mode} channels={draft.channels} physical={draft.physical} newId={newId} images={images}
            onChange={(item) => onChange({ ...draft, modes: replaceDraftRow(all, item) })} />
        </fieldset>
      ) : <p className="hint qxf-empty">{t.noModes}</p>}
    </section>
  );
}

function ModeLayoutFields({ mode, channels, physical, images, newId, onChange }: {
  mode: QxfModeDraft;
  channels: QxfChannelDraft[];
  physical: QxfPhysicalDraft;
  images: GoboImages;
  newId: NewId;
  onChange: (next: QxfModeDraft) => void;
}): ReactElement {
  const texts = useT();
  const t = texts.definitionEditor;
  const [wanted, setWanted] = useState("");
  const [binding, setBinding] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const headsId = useId();
  const slots = mode.channels;
  const channelById = new Map(channels.map((item) => [item.id, item]));
  const nameOfChannel = (id: string) => channelById.get(id)?.name || t.unnamed;
  const available = channels.filter(({ id }) => !slots.some((slot) => slot.channel === id));
  const selected = available.find(({ id }) => id === wanted) ?? available[0];
  const bindingFrom = slots.find((slot) => slot.id === binding) ?? slots[0];
  const addSlot = () => {
    if (!selected || slots.length >= 512) return;
    onChange({ ...mode, channels: slots.concat({ id: newId("slot"), channel: selected.id }) });
  };
  const slotName = (id: string) => {
    const index = slots.findIndex((item) => item.id === id);
    const channel = slots[index]?.channel;
    return channel ? `${index + 1} · ${nameOfChannel(channel)}` : "—";
  };
  return (
    <>
      {slots.length > 0 && (
        <details className="qxf-subsection qxf-disclosure">
          <summary>{t.heads}{mode.heads.length > 0 ? ` (${mode.heads.length})` : ""}</summary>
          <p className="hint">{t.headHelp}</p>
          <div className="qxf-heads">
            {mode.heads.map((head, index) => {
              const label = `${t.head} ${index + 1}`;
              const empty = !head.channels.length;
              const errorId = `${headsId}-${index}`;
              return (
                <fieldset key={head.id} tabIndex={-1} data-qxf-head={head.id}
                  aria-invalid={empty || undefined} aria-describedby={empty ? errorId : undefined}>
                  <legend>{label}</legend>
                  {empty && <p className="error qxf-field-error" id={errorId}>{t.emptyHead}</p>}
                  <div className="qxf-head-choices">
                    {slots.map(({ id }) => (
                      <label className="inline" key={id}>
                        <input type="checkbox" checked={head.channels.includes(id)} onChange={(event) => {
                          const next = event.target.checked ? head.channels.concat(id) : head.channels.filter((slot) => slot !== id);
                          onChange({ ...mode, heads: replaceDraftRow(mode.heads, { ...head, channels: next }) });
                        }} />
                        {slotName(id)}
                      </label>
                    ))}
                  </div>
                  <RowActions label={label} onRemove={() => onChange({ ...mode, heads: mode.heads.filter(({ id }) => id !== head.id) })} />
                </fieldset>
              );
            })}
          </div>
          <button type="button" onClick={() => onChange({ ...mode, heads: mode.heads.concat({ id: newId("head"), channels: [] }) })}>{t.addHead}</button>
        </details>
      )}
      <section className="qxf-subsection" aria-label={t.modeOrder}>
        <h3>{t.modeOrder}</h3>
        {!slots.length && <p className="hint">{t.noSlots}</p>}
        {slots.length > 0 && (
          <ol className="qxf-slots">
            {slots.map((slot, index) => {
              const channelName = nameOfChannel(slot.channel);
              return (
                <li key={slot.id}>
                  <span className="qxf-slot-number" aria-hidden="true">{index + 1}</span>
                  <div><strong>{channelName}</strong>
                    {slot.actsOn && <small className="hint">{t.binding}{texts.colon} {slotName(slot.actsOn)}</small>}
                  </div>
                  <RowActions label={channelName} index={index} count={slots.length}
                    onMove={(step) => onChange({ ...mode, channels: moveDraftRow(slots, index, step) })}
                    onRemove={() => onChange(removeModeSlots(mode, new Set([slot.id])))} />
                </li>
              );
            })}
          </ol>
        )}
        {selected && slots.length < 512 && (
          <div className="qxf-add-slot">
            <label className="field">
              <span>{t.channel}</span>
              <select value={selected.id} onChange={(event) => setWanted(event.target.value)}>
                {available.map((item) => <option key={item.id} value={item.id}>{item.name || t.unnamed}</option>)}
              </select>
            </label>
            <button type="button" onClick={addSlot}>{t.addSlot}</button>
          </div>
        )}
      </section>
      {bindingFrom && slots.length > 1 && (
        <details className="qxf-subsection qxf-disclosure">
          <summary>{t.bindings}</summary>
          <p className="hint">{t.bindingHelp}</p>
          <div className="qxf-fields">
            <label className="field">
              <span>{t.bindingSource}</span>
              <select value={bindingFrom.id} onChange={(event) => setBinding(event.target.value)}>
                {slots.map((item) => <option key={item.id} value={item.id}>{slotName(item.id)}</option>)}
              </select>
            </label>
            <label className="field">
              <span>{t.binding}</span>
              <select value={bindingFrom.actsOn ?? ""} onChange={(event) => {
                onChange({ ...mode, channels: replaceDraftRow(slots, { ...bindingFrom, actsOn: optional(event.target.value) }) });
              }}>
                <option value="">{t.noBinding}</option>
                {slots.filter(({ id }) => id !== bindingFrom.id).map((item) => <option key={item.id} value={item.id}>{slotName(item.id)}</option>)}
              </select>
            </label>
          </div>
        </details>
      )}
      <details className="qxf-subsection qxf-disclosure">
        <summary>{t.modePhysical}</summary>
        <p className="hint">{t.physicalOverride}</p>
        <PhysicalFields fields={mode.physical} inherited={physical} onChange={(fields) => onChange({ ...mode, physical: fields })} />
      </details>
      {slots.length > 0 && (
        <details className="qxf-subsection qxf-disclosure" onToggle={(event) => setPreviewOpen(event.currentTarget.open)}>
          <summary>{t.previewMode}</summary>
          <dl className="qxf-mode-preview">
            {slots.map((slot, index) => {
              const channel = channelById.get(slot.channel);
              const heads = mode.heads.flatMap((head, position) => head.channels.includes(slot.id) ? [`${t.head} ${position + 1}`] : []);
              return (
                <div key={slot.id}>
                  <dt><span className="qxf-slot-number">{index + 1}</span> {nameOfChannel(slot.channel)}</dt>
                  <dd>
                    <span className="hint">{[channel?.preset || channel?.group, ...heads].filter(Boolean).join(" · ")}</span>
                    {Boolean(channel?.capabilities.length) && (
                      <ul className="qxf-preview-ranges">
                        {channel?.capabilities.map((cap) => (
                          <li key={cap.id}>
                            {cap.color && isSlotColour(cap.color) && <i className="qxf-colour-dot" style={{ background: cap.color }} aria-hidden="true" />}
                            <span className="qxf-slot-number">{cap.min === cap.max ? cap.min : `${cap.min}–${cap.max}`}</span>
                            {cap.name && ` ${cap.name}`}
                            {cap.preset && <small className="hint"> · {cap.preset}</small>}
                            {previewOpen && cap.image && <div className="qxf-mode-artwork">
                              <GoboArtworkPreview reference={cap.image} resource={images.get(cap.image)} name={cap.name || nameOfChannel(slot.channel)} />
                            </div>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        </details>
      )}
    </>
  );
}

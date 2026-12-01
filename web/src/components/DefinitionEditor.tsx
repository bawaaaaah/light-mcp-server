import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { askConfirm, useUnmountSignal } from "./AskConfirm";
import type { DefinitionMigrationReport, OtherVenueUse, QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands";
import type { MigrationRestoreReview } from "../../../src/plugins/light/commands/library-edit-publication";
import type { Carried } from "../../../src/plugins/light/venue/mode-change";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-draft";
import type { GoboImageKey } from "../../../src/plugins/light/venue/gobo-image";
import type { GoboReference } from "../../../src/plugins/light/venue/gobo-reference";
import { ApiError, cmd, downloadLibraryDefinition } from "../api";
import { labelDefinitionVersions, type DefinitionVersion } from "../definition-versions";
import { fileBase64 } from "../file-base64";
import { draftArtworkChanges, draftReadiness, sameDraftStructure, type EmptyDraftHead } from "../fixture-draft";
import { useT } from "../i18n-context";
import { ChannelFields, DraftText, ModeFields, PhysicalFields } from "./DefinitionEditorFields";
import { GoboArtworkPreview, type GoboImages, type UploadGobo } from "./GoboArtwork";
import { DefinitionMigrationPreview, hasMigrationReport, sameMigrationOptions, type MigrationOptions } from "./DefinitionMigrationPreview";
import { DefinitionVenueCorrections } from "./DefinitionVenueCorrections";
import { Modal } from "./Modal";
import { DefinitionAudition } from "./DefinitionAudition";
import { fixtureTypes } from "../qxf-editor-options";
import "./DefinitionEditor.css";

interface EditableDefinition {
  draft: QxfDraft;
  images: GoboReference[];
  version: string;
  versions: DefinitionVersion[];
  folder?: "venue" | "shared";
}

interface DefinitionPlan {
  id: string;
  file: string;
  manufacturer: string;
  model: string;
  folder?: "venue" | "shared";
  otherVenues?: OtherVenueUse[];
  token: string;
  sourceVersion: string;
  reviewVersion: string;
  usedBy: { id: string; name: string }[];
  blockers: string[];
  sharedShows: { id: string; name: string }[];
  references: { fixture: string; carried: Carried[] }[];
  unchanged: boolean;
  images?: GoboReference[];
  previous?: string;
  receipt?: MigrationRestoreReview;
  migration?: DefinitionMigrationReport;
}

type Change = ({ kind: "save"; args: { source: QxfEditSource; version: string; draft: QxfDraft; everyone?: boolean } } |
  { kind: "restore"; args: { id: string; previous: string; version: string; everyone?: boolean } }) & { migrationOptions?: MigrationOptions };

type Review = { change: Change; plan: DefinitionPlan };
const commandOf = (change: Change) => change.kind === "save" ? "library.edit" : "library.edit.restore";
const sections = ["identity", "channels", "modes", "physical", "audition", "corrections", "history"] as const;
type Section = (typeof sections)[number];

export function DefinitionEditor({ initialSource, initialMode, showSession, onClose, onSaved }: {
  initialSource: QxfEditSource;
  initialMode?: string;
  showSession?: string;
  onClose: () => void;
  onSaved: () => void;
}): ReactElement {
  const texts = useT();
  const unmounted = useUnmountSignal();
  const t = texts.definitionEditor;
  const id = useId();
  const [source, setSource] = useState(initialSource);
  const [opened, setOpened] = useState<EditableDefinition>();
  const [draft, setDraft] = useState<QxfDraft>();
  const [uploadedImages, setUploadedImages] = useState<GoboReference[]>([]);
  const [tab, setTab] = useState<Section>(initialMode ? "modes" : "identity");
  const [attempt, setAttempt] = useState(0);
  const [activeChannel, setActiveChannel] = useState("");
  const [activeMode, setActiveMode] = useState("");
  const [review, setReview] = useState<Review>();
  const versionList = tab === "history" || review?.change.kind === "restore" ? opened?.versions : undefined;
  const versions = useMemo(() => labelDefinitionVersions(versionList ?? []), [versionList]);
  const [migrationOptions, setMigrationOptions] = useState<MigrationOptions>({});
  const [error, setError] = useState("");
  const [stale, setStale] = useState<"plan" | "source" | "unknown">();
  const [status, setStatus] = useState<{ message: string; label: string }>();
  const [lastVersion, setLastVersion] = useState<string>();
  const [busy, setBusy] = useState(false);
  /** A shared file being saved: the choice between editing it for everyone and a copy for this venue. */
  const [choosing, setChoosing] = useState(false);
  const working = useRef(false);
  const alive = useRef(true);
  /** The private copy just made from a shared file, already opened with the draft kept. */
  const adopted = useRef<QxfEditSource>(undefined);
  const count = useRef(0);
  const body = useRef<HTMLDivElement>(null);
  const errorBox = useRef<HTMLParagraphElement>(null);
  const reviewTitle = useRef<HTMLHeadingElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const privateFile = source.kind === "library" && source.action === "edit";
  const sharedFile = privateFile && opened?.folder === "shared";
  const template = source.kind === "library" && source.action === "copy";
  const available = privateFile ? sections : sections.slice(0, -1);
  const newId = (stem: string) => `new-${stem}-${++count.current}`;
  const ready = draft ? draftReadiness(draft) : undefined;
  const migrationPending = review && !sameMigrationOptions(migrationOptions, review.change.migrationOptions);
  const sourceUnverified = stale === "source" || stale === "unknown";
  const images = new Map(opened?.images.map((image) => [image.reference, image]));
  for (const image of uploadedImages) images.set(image.reference, image);
  const original = opened?.draft;
  const changedLayout = Boolean(draft && original && !sameDraftStructure(original, draft));
  const dirty = Boolean(draft && original && (changedLayout ||
    draft.manufacturer !== original.manufacturer || draft.model !== original.model || draft.type !== original.type || draft.notes !== original.notes));
  const structureChanged = Boolean(draft && (source.kind === "empty" || changedLayout));
  const invalid = structureChanged && ready && (ready.duplicateChannels || ready.duplicateModes || ready.invalidRanges.length > 0 ||
    ready.invalidColours.length > 0 || ready.missingGroups.length > 0 || ready.invalidBeam || ready.invalidPhysical || ready.emptyHeads.length > 0);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (adopted.current === source) {
      adopted.current = undefined;
      return;
    }
    let disposed = false;
    void cmd<EditableDefinition>("library.edit.open", { source }, showSession ? { showSession } : undefined).then(
      (next) => {
        if (disposed) return;
        setOpened(next);
        setDraft(next.draft);
        if (initialMode) setActiveMode((current) => current || next.draft.modes.find(({ name }) => name === initialMode)?.id || "");
      },
      (cause: Error) => { if (!disposed) setError(cause.message); },
    );
    return () => { disposed = true; };
  }, [source, attempt, initialMode, showSession]);

  const sourceChanged = useCallback(() => {
    setStale("source");
    setError(t.staleSource);
  }, [t.staleSource]);
  const reloadDraft = async () => {
    if (working.current || (dirty && !(await askConfirm(texts, t.reloadConfirm, { signal: unmounted() })))) return;
    setError("");
    setStatus(undefined);
    setStale(undefined);
    setOpened(undefined);
    setDraft(undefined);
    setUploadedImages([]);
    setReview(undefined);
    setAttempt((n) => n + 1);
  };
  const changeDraft = (next: QxfDraft) => {
    setDraft(next);
    if (stale !== "source" && stale !== "unknown") setError("");
    setStatus(undefined);
  };
  const verifyVersion = async () => {
    // The server uses one refusal for a changed source or changed review. Compare the current
    // source independently, keeping both the user's draft and the version it was based on.
    const current = await cmd<EditableDefinition>("library.edit.open", { source }, showSession ? { showSession } : undefined).catch(() => undefined);
    if (!current) {
      setStale("unknown");
      setError(t.staleUnknown);
    } else if (opened?.version === current.version) {
      setStale(review ? "plan" : undefined);
      setError(review ? t.stalePlan : "");
    } else sourceChanged();
  };
  const run = async (task: () => Promise<void>, reportError?: (message: string) => void) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    if (!reportError) setError("");
    try {
      await task();
    } catch (cause) {
      if (reportError) {
        reportError((cause as Error).message);
      } else {
        const detail = cause instanceof ApiError ? cause.detail : undefined;
        const changedPlan = review && typeof detail?.token === "string" && detail.token !== review.plan.token;
        if (detail?.stale === true || changedPlan) await verifyVersion();
        else setError((cause as Error).message);
        window.requestAnimationFrame(() => errorBox.current?.focus());
      }
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const uploadGobo: UploadGobo = (file, attach, reportError) => run(async () => {
    const { reference, id: assetId, format } = await cmd<GoboImageKey & { reference: string }>("library.gobo.put", { base64: await fileBase64(file) });
    setUploadedImages((previous) => previous.filter((image) => image.reference !== reference).concat({
      reference, status: "available", asset: { id: assetId, format },
    }));
    attach(reference);
  }, reportError);
  const requestReview = async (change: Change) => {
    const requestPlan = async (reviewOptions: MigrationOptions) => {
      const next = await cmd<DefinitionPlan>(commandOf(change), { ...change.args, ...reviewOptions, dryRun: true }, showSession ? { showSession } : undefined);
      if (review && next.sourceVersion !== review.plan.sourceVersion) {
        sourceChanged();
        window.requestAnimationFrame(() => errorBox.current?.focus());
        return undefined;
      }
      return next;
    };
    let options = change.migrationOptions ?? {};
    let plan = await requestPlan(options);
    if (!plan) return;
    // Confirmations belong to the report the operator saw. An intervening patch or show edit
    // may alter the scope even during the dry run that carries a confirmation.
    const changedScope = (options.force || options.confirmLosses || options.confirmShared) && review && review.plan.reviewVersion !== plan.reviewVersion;
    if (changedScope) {
      options = { modeMap: options.modeMap };
      plan = await requestPlan(options);
      if (!plan) return;
    }
    setReview({ change: { ...change, migrationOptions: options }, plan });
    setMigrationOptions(options);
    setStale(undefined);
    setChoosing(false);
    body.current?.scrollTo(0, 0);
    window.requestAnimationFrame(() => reviewTitle.current?.focus({ preventScroll: true }));
  };
  // A shared file restores in place, for everyone, like the save it undoes.
  const preview = (change: Change) => void run(() => requestReview(change.kind === "restore" && sharedFile ? { ...change, args: { ...change.args, everyone: true } } : change));
  /** « Copie pour ce lieu »: the existing same-name copy, then the review of the draft against it. */
  const copyForVenue = () => void run(async () => {
    if (source.kind !== "library" || !draft) return;
    const session = showSession ? { showSession } : undefined;
    const { id: copy } = await cmd<{ id: string }>("library.duplicate", { id: source.id, sameName: true, requireEffective: true }, session);
    if (!alive.current) return;
    const copied: QxfEditSource = { kind: "library", id: copy, action: "edit" };
    const next = await cmd<EditableDefinition>("library.edit.open", { source: copied }, session);
    if (!alive.current) return;
    adopted.current = copied;
    setSource(copied);
    setOpened(next);
    onSaved();
    await requestReview({ kind: "save", args: { source: copied, version: next.version, draft } });
  });
  const commit = () => {
    if (!review || stale || migrationPending || review.plan.blockers.length) return;
    void run(async () => {
      const changed = await cmd<DefinitionPlan>(commandOf(review.change), { ...review.change.args, ...review.change.migrationOptions, token: review.plan.token }, showSession ? { showSession } : undefined);
      setStatus({
        message: changed.unchanged ? t.unchanged : review.change.kind === "restore" ? t.restored : t.saved,
        label: `${changed.manufacturer} ${changed.model}`,
      });
      setLastVersion(changed.previous);
      setReview(undefined);
      setOpened(undefined);
      setDraft(undefined);
      setUploadedImages([]);
      setSource({ kind: "library", id: changed.id, action: "edit" });
      onSaved();
      window.requestAnimationFrame(() => body.current?.scrollTo(0, 0));
    });
  };
  const restore = async (previous: string) => {
    if (!privateFile || !opened || sourceUnverified || (dirty && !(await askConfirm(texts, t.discard, { signal: unmounted() })))) return;
    preview({ kind: "restore", args: { id: source.id, previous, version: opened.version } });
  };
  const focusTab = (next: Section) => {
    setTab(next);
    body.current?.scrollTo(0, 0);
  };
  const goToHead = ({ modeId, headId }: EmptyDraftHead) => {
    setActiveMode(modeId);
    focusTab("modes");
    window.requestAnimationFrame(() => {
      const field = body.current?.querySelector<HTMLElement>(`[data-qxf-head="${CSS.escape(headId)}"]`);
      const section = field?.closest("details");
      if (section) section.open = true;
      field?.focus();
    });
  };
  const tabKeys = (event: KeyboardEvent<HTMLElement>, index: number) => {
    const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? available.length - 1 :
      event.key === "ArrowLeft" ? (index + available.length - 1) % available.length :
      event.key === "ArrowRight" ? (index + 1) % available.length : -1;
    const next = available[nextIndex];
    if (!next) return;
    event.preventDefault();
    focusTab(next);
    document.getElementById(`${id}-tab-${next}`)?.focus();
  };
  const dismiss = () => {
    if (working.current) return;
    if (choosing && !review) {
      setChoosing(false);
      window.requestAnimationFrame(() => previewButton.current?.focus());
    } else if (review) {
      setReview(undefined);
      if (stale === "plan" && review.change.kind === "restore") setStale(undefined);
      if (!stale || stale === "plan") setError("");
      window.requestAnimationFrame(() => {
        const target = stale === "source" || stale === "unknown" ? errorBox.current : previewButton.current;
        target?.focus();
      });
    } else if (!dirty) {
      onClose();
    } else {
      void askConfirm(texts, t.discard, { signal: unmounted() }).then((yes) => yes && onClose());
    }
  };
  const label = draft ? [draft.manufacturer, draft.model].filter(Boolean).join(" ") || t.untitled : status?.label ?? t.untitled;
  return (
    <Modal label={t.title} className={review ? "qxf-editor qxf-editor-review" : "qxf-editor"} onClose={dismiss}>
      <header className="qxf-editor-header">
        <div><span className="hint">{t.title}</span><h2>{label}</h2></div>
        {!review && <button type="button" className="ghost" onClick={dismiss} disabled={busy}>{texts.close}</button>}
      </header>
      {draft && !review && !choosing && (
        <div className="qxf-tabs" role="tablist" aria-label={t.editGroup}>
          {available.map((section, index) => (
            <button id={`${id}-tab-${section}`} key={section} type="button" role="tab" aria-selected={tab === section}
              aria-controls={`${id}-panel`} tabIndex={tab === section ? 0 : -1} disabled={busy} onClick={() => focusTab(section)}
              onKeyDown={(event) => tabKeys(event, index)}>{t[section]}</button>
          ))}
        </div>
      )}
      <div className="qxf-editor-body" ref={body}>
        {review ? (
          <section className="qxf-review" aria-labelledby={`${id}-review`}>
            <h3 ref={reviewTitle} tabIndex={-1} id={`${id}-review`}>{review.change.kind === "save" ? t.previewTitle : t.restoreTitle}</h3>
            {!stale && <ReviewContents review={review} opened={opened} versions={versions} images={images} migrationOptions={migrationOptions} busy={busy} onMigrationOptions={setMigrationOptions} />}
          </section>
        ) : choosing && draft ? (
          <SharedSaveChoice busy={busy} onEveryone={() => { if (opened) preview({ kind: "save", args: { source, version: opened.version, draft, everyone: true } }); }}
            onCopy={copyForVenue} />
        ) : draft ? (
          <fieldset className="qxf-panel" disabled={busy} id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${tab}`}>
            {tab === "identity" && (
              <>
                <h3>{t.identity}</h3>
                {template && <p className="hint">{t.copyHelp}</p>}
                {privateFile && opened && <p className="hint">{sharedFile ? t.sharedHelp : t.privateHelp}</p>}
                <div className="qxf-fields">
                  <DraftText label={texts.libraryPage.manufacturer} value={draft.manufacturer} onChange={(manufacturer) => changeDraft({ ...draft, manufacturer })} />
                  <DraftText label={texts.libraryPage.colModel} value={draft.model} onChange={(model) => changeDraft({ ...draft, model })} />
                  <DraftText label={texts.libraryPage.type} value={draft.type} suggestions={fixtureTypes} labels={texts.lieu.fixtureTypes} onChange={(type) => changeDraft({ ...draft, type })} />
                </div>
                <label className="field qxf-notes">
                  <span>{texts.notes}</span>
                  <textarea rows={4} value={draft.notes} onChange={(event) => changeDraft({ ...draft, notes: event.target.value })} />
                </label>
              </>
            )}
            {tab === "channels" && <ChannelFields draft={draft} original={opened?.draft.channels ?? []} images={images} uploadGobo={uploadGobo}
              active={activeChannel} setActive={setActiveChannel} onChange={changeDraft} newId={newId} />}
            {tab === "modes" && <ModeFields draft={draft} sourceModes={opened?.draft.modes ?? []} images={images}
              active={activeMode} setActive={setActiveMode} onChange={changeDraft} newId={newId} />}
            {tab === "physical" && (
              <>
                <h3>{t.physical}</h3>
                <p className="hint">{t.physicalDefaults}</p>
                <PhysicalFields fields={draft.physical} onChange={(physical) => changeDraft({ ...draft, physical })} />
              </>
            )}
            {tab === "corrections" && (source.kind === "library" && opened
              ? !sourceUnverified && <DefinitionVenueCorrections key={opened.version} source={source} version={opened.version} dirty={dirty} onStaleSource={sourceChanged} />
              : <><h3>{t.corrections}</h3><p>{t.correctionDraft}</p></>)}
            {tab === "audition" && opened && <DefinitionAudition source={source} version={opened.version} draft={draft} saved={opened.draft} initialMode={activeMode}
              sourceUnverified={sourceUnverified} onSourceChanged={sourceChanged} />}
            {tab === "history" && (
              <>
                <h3>{t.versionHistory}</h3>
                {!versions.length && <p className="hint">{t.noHistory}</p>}
                <ul className="qxf-history">
                  {versions.map(({ stamp, at, label: timeLabel, migration }) => (
                    <li key={stamp}><span><time dateTime={at}>{timeLabel}</time>
                      {migration && <> · {t.migrationVersion}</>}</span>
                      <button type="button" className="ghost" disabled={sourceUnverified} onClick={() => void restore(stamp)}>{t.restoreReview}</button></li>
                  ))}
                </ul>
              </>
            )}
          </fieldset>
        ) : !error && !status && <p className="hint" role="status">{texts.loading}</p>}
        {error && <p className={stale ? "warn qxf-errors qxf-stale" : "error qxf-errors"} role="alert" tabIndex={-1} ref={errorBox}>{error}</p>}
        {stale === "unknown" && <button type="button" disabled={busy} onClick={() => void run(verifyVersion)}>{t.verifyVersion}</button>}
        {((!draft && error) || stale === "source") && <button type="button" aria-disabled={busy || undefined} onClick={() => void reloadDraft()}>{t.refreshDraft}</button>}
      </div>
      {(review || choosing || tab !== "corrections") && <footer className="qxf-editor-footer">
        {!review && !choosing && draft && ready && !ready.complete && <p className="hint">{t.required}</p>}
        {!review && !choosing && ready && invalid && (
          <ul className="warn qxf-validation" aria-live="polite">
            {ready.duplicateChannels && <li>{t.duplicateChannels}</li>}
            {ready.duplicateModes && <li>{t.duplicateModes}</li>}
            {ready.invalidRanges.length > 0 && <li>{t.badRanges} {ready.invalidRanges.map(({ name }) => name).join(", ")}</li>}
            {ready.invalidColours.length > 0 && <li>{t.invalidColour} {ready.invalidColours.map(({ name }) => name).join(", ")}</li>}
            {ready.missingGroups.length > 0 && <li>{t.missingGroups}</li>}
            {ready.invalidBeam && <li>{t.invalidBeam}</li>}
            {ready.invalidPhysical && <li>{t.checkPhysical}</li>}
            {ready.emptyHeads.map((head) => (
              <li key={`${head.modeId}:${head.headId}`}>
                <button type="button" className="ghost qxf-reveal-error" onClick={() => goToHead(head)}>
                  {t.emptyHeadLink.replace("{mode}", () => head.modeName || t.unnamed).replace("{n}", String(head.number))}
                </button>
              </li>
            ))}
          </ul>
        )}
        {status && !review && <p role="status">{status.message}</p>}
        <div className="qxf-editor-actions">
          {choosing && !review ? (
            <button type="button" className="ghost" disabled={busy} onClick={dismiss}>{t.back}</button>
          ) : review ? (
            <>
              <button type="button" className="ghost" disabled={busy} onClick={dismiss}>{t.back}</button>
              {stale === "plan" ? (
                <button type="button" className="primary" disabled={busy} onClick={() => preview({
                  ...review.change, migrationOptions: { modeMap: review.change.migrationOptions?.modeMap },
                })}>
                  {busy ? texts.loading : t.refreshPreview}
                </button>
              ) : migrationPending && !stale ? (
                <button type="button" className="primary" disabled={busy} onClick={() => preview({ ...review.change, migrationOptions })}>
                  {busy ? texts.loading : texts.definitionMigration.review}
                </button>
              ) : (
                <button type="button" className="primary" disabled={busy || stale !== undefined || review.plan.blockers.length > 0} onClick={commit}>
                  {busy ? texts.loading : review.change.kind === "save" ? t.save : t.restore}
                </button>
              )}
            </>
          ) : (
            <>
              {privateFile && opened && (
                <button type="button" className="ghost" disabled={busy || dirty} onClick={() => void run(async () => {
                  await downloadLibraryDefinition(source.id);
                })}>{texts.qxfExport}</button>
              )}
              {lastVersion && <button type="button" className="ghost" disabled={busy || !opened || sourceUnverified} onClick={() => void restore(lastVersion)}>{t.undoSave}</button>}
              {draft && opened && (
                <button ref={previewButton} className="primary" type="button" disabled={busy || sourceUnverified || !ready?.complete || Boolean(invalid)}
                  onClick={() => sharedFile ? setChoosing(true) : preview({ kind: "save", args: { source, version: opened.version, draft } })}>
                  {busy ? texts.loading : stale === "plan" ? t.refreshPreview : t.previewSave}
                </button>
              )}
            </>
          )}
        </div>
      </footer>}
    </Modal>
  );
}

/** The two ways of saving a shared definition, offered at its first save rather than on opening. */
function SharedSaveChoice({ busy, onEveryone, onCopy }: { busy: boolean; onEveryone: () => void; onCopy: () => void }): ReactElement {
  const t = useT().definitionEditor;
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <section className="qxf-review qxf-shared-choice" aria-labelledby={`${id}-title`}>
      <h3 ref={title} tabIndex={-1} id={`${id}-title`}>{t.sharedChoiceTitle}</h3>
      <p>{t.sharedChoiceHelp}</p>
      <ul className="qxf-shared-options">
        <li>
          <button type="button" className="primary" disabled={busy} aria-describedby={`${id}-everyone`} onClick={onEveryone}>{t.editEveryone}</button>
          <p className="hint" id={`${id}-everyone`}>{t.editEveryoneHelp}</p>
        </li>
        <li>
          <button type="button" disabled={busy} aria-describedby={`${id}-copy`} onClick={onCopy}>{t.copyVenue}</button>
          <p className="hint" id={`${id}-copy`}>{t.copyVenueHelp}</p>
        </li>
      </ul>
    </section>
  );
}

function ReviewContents({ review, opened, versions, images, migrationOptions, busy, onMigrationOptions }: {
  review: Review;
  opened?: EditableDefinition;
  versions: ReturnType<typeof labelDefinitionVersions>;
  images: GoboImages;
  migrationOptions: MigrationOptions;
  busy: boolean;
  onMigrationOptions: (options: MigrationOptions) => void;
}): ReactElement {
  const texts = useT();
  const t = texts.definitionEditor;
  const { change, plan } = review;
  const previous = change.kind === "restore" ? change.args.previous : undefined;
  const restoredVersion = versions.find(({ stamp }) => stamp === previous);
  const refs = plan.references.filter(({ carried }) => carried.length > 0);
  const migration = hasMigrationReport(plan.migration) ? plan.migration : undefined;
  const artworkChanges = change.kind === "save" ? draftArtworkChanges(opened?.draft.channels ?? [], change.args.draft.channels) : [];
  const missingOnRestore = change.kind === "restore" ? plan.images?.filter(({ status }) => status === "missing") : undefined;
  return (
    <>
      <dl className="qxf-save-file">
        <dt>{plan.folder === "shared" ? t.sharedDestination : t.destination}</dt><dd>{plan.file}</dd>
        {restoredVersion && <><dt>{t.restoreVersion}</dt><dd><time dateTime={restoredVersion.at}>{restoredVersion.label}</time></dd></>}
        {change.kind === "save" && (
          <><dt>{t.modes}</dt><dd>{change.args.draft.modes.map((mode) => `${mode.name} · ${mode.channels.length} DMX`).join("  /  ")}</dd></>
        )}
      </dl>
      {plan.receipt && <dl className="qxf-save-file">
        <dt>{t.migrationFiles}</dt><dd>{plan.receipt.members}</dd>
        {plan.receipt.restored.length > 0 && <><dt>{t.exactRestore}</dt><dd>{plan.receipt.restored.length}</dd></>}
        {plan.receipt.remapped.length > 0 && <><dt>{t.currentRemap}</dt><dd><ul className="qxf-remap-files">{plan.receipt.remapped.map(file => <li key={file}>{file}</li>)}</ul></dd></>}
      </dl>}
      {migration && <DefinitionMigrationPreview report={migration} sharedShows={plan.sharedShows} options={migrationOptions}
        appliedOptions={change.migrationOptions} disabled={busy} onChange={onMigrationOptions} />}
      {artworkChanges.length > 0 && (
        <section className="qxf-subsection">
          <h4>{t.goboChanges}</h4>
          <ul className="qxf-review-artworks">
            {artworkChanges.map(({ key, channel, name, reference }) => (
              <li key={key}>
                <strong>{channel}{name && ` · ${name}`}</strong>
                {reference
                  ? <GoboArtworkPreview reference={reference} resource={images.get(reference)} name={name || channel} />
                  : <span className="hint">{t.goboRemoved}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!!missingOnRestore?.length && (
        <section className="qxf-subsection">
          <h4>{t.goboRestoreMissing}</h4>
          <ul className="qxf-review-artworks">
            {missingOnRestore.map(({ reference }) => <li key={reference} className="qxf-gobo-missing"><code>{reference}</code></li>)}
          </ul>
        </section>
      )}
      {plan.folder === "shared" && (
        <section className="qxf-subsection">
          <h4>{t.otherVenues}</h4>
          {plan.otherVenues?.length ? (
            <ul>{plan.otherVenues.map(({ venue, name, fixtures, shows }) => (
              <li key={venue}>{name} · {fixtures.join(", ")}{shows.length > 0 && <> · {t.otherVenueShows.replace("{list}", () => shows.map((show) => show.name).join(", "))}</>}</li>
            ))}</ul>
          ) : <p className="hint">{t.noOtherVenue}</p>}
        </section>
      )}
      {plan.unchanged && <p className="hint">{t.unchanged}</p>}
      {plan.blockers.length > 0 && (
        <div className="qxf-save-blockers" role="alert">
          <strong>{change.kind === "restore" ? t.restoreBlocked : t.blocked}</strong>
          <ul>{plan.blockers.map((message, index) => <li key={index}>{message}</li>)}</ul>
        </div>
      )}
      {!migration && (plan.usedBy.length > 0 ? (
        <section className="qxf-subsection">
          <h4>{t.usedBy}</h4>
          <ul>{plan.usedBy.map(({ id, name }) => <li key={id}>{name}</li>)}</ul>
        </section>
      ) : <p>{t.noFixtures}</p>)}
      {!migration && plan.sharedShows.length > 0 && (
        <section className="qxf-subsection">
          <h4>{t.shows}</h4>
          <ul>{plan.sharedShows.map(({ id, name }) => <li key={id}>{name}</li>)}</ul>
        </section>
      )}
      {!migration && refs.length > 0 && (
        <section className="qxf-subsection">
          <h4>{t.references}</h4>
          {refs.map(({ fixture, carried }) => (
            <div key={fixture}>
              <h5>{plan.usedBy.find(({ id }) => id === fixture)?.name ?? fixture}</h5>
              <ul>{carried.map((item, index) => <li key={`${item.kind}-${item.id}-${index}`}>
                {item.name}{item.channel && ` · ${item.channel}`} · {item.fate === "lost" ? t.lost : t.moved}
              </li>)}</ul>
            </div>
          ))}
        </section>
      )}
    </>
  );
}

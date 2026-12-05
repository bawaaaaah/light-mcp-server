import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { InstallItem } from "../../../src/plugins/light/data/install-archive.js";
import type { InstallOptions, InstallPreview, InstallRow } from "../../../src/plugins/light/data/install-plan.js";
import { canRemoveInstallItem, defaultInstallItem } from "../../../src/plugins/light/data/install-wire.js";
import { downloadInstallation, installationImport, installationInventory } from "../api";
import { CheckTreeModel, completeTreeSelection } from "../check-tree";
import { useT } from "../i18n-context";
import { installItemLabel, installTree, installTreeMessages, removalKey, secretBranch } from "../install-tree";
import { CheckTree } from "./CheckTree";
import { FilePicker } from "./FilePicker";
import { Modal } from "./Modal";
import { SegmentedRadio } from "./SegmentedRadio";
import "./Installation.css";

export function Installation(): ReactElement {
  const t = useT().installation;
  const [dialog, setDialog] = useState<"export" | "import">();
  const close = () => setDialog(undefined);
  return (
    <section>
      <h2>{t.title}</h2>
      <div className="row">
        <button type="button" onClick={() => setDialog("export")}>{t.exportTitle}</button>
        <button type="button" onClick={() => setDialog("import")}>{t.importTitle}</button>
      </div>
      {dialog === "export" && <InstallationExport onClose={close} />}
      {dialog === "import" && <InstallationImport onClose={close} />}
    </section>
  );
}

function InstallationExport({ onClose }: { onClose: () => void }): ReactElement {
  const text = useT();
  const t = text.installation;
  const [items, setItems] = useState<InstallItem[]>();
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const tree = useMemo(() => items ? installTree(items, t) : [], [items, t]);
  useEffect(() => {
    let mounted = true;
    void installationInventory().then(({ items: available }) => {
      if (!mounted) return;
      setItems(available);
      setChecked(completeTreeSelection(installTree(available, t), new Set(available.filter(defaultInstallItem).map((item) => item.key))));
    }).catch((e: Error) => { if (mounted) setError(e.message); });
    return () => { mounted = false; };
  }, [t]);
  const secrets = items?.some((item) => item.kind === "secret" && checked.has(item.key));
  const run = async () => {
    setError("");
    setBusy(true);
    try {
      await downloadInstallation(checked, secrets && password ? password : undefined);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal label={t.exportTitle} className="installation-dialog" onClose={() => { if (!busy) onClose(); }}>
      <h2>{t.exportTitle}</h2>
      {items ? <CheckTree label={t.contents} nodes={tree} checked={checked} onChange={(next) => { if (!busy) setChecked(next); }} messages={installTreeMessages(t)} /> : !error && <p role="status">{text.loading}</p>}
      {secrets && (
        <label className="field installation-password">
          <span>{t.optionalPassword}</span>
          <input type="password" autoComplete="new-password" value={password} maxLength={1024} onChange={(event) => setPassword(event.target.value)} />
          {!password && <small className="hint">{t.unencrypted}</small>}
        </label>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row installation-actions">
        <button type="button" onClick={onClose} disabled={busy}>{text.cancel}</button>
        <button type="button" className="primary" disabled={busy || checked.size === 0} onClick={() => void run()}>{busy ? text.loading : t.export}</button>
      </div>
    </Modal>
  );
}

interface ImportSource {
  readonly items: readonly InstallItem[];
  readonly rows: ReadonlyMap<string, InstallRow>;
  readonly destination: ReadonlyMap<string, InstallItem>;
  readonly encrypted: boolean;
}

interface ImportRecipe {
  readonly mode: "merge" | "replace";
  readonly checked: ReadonlySet<string>;
  readonly copies: ReadonlySet<string>;
  readonly importSecrets: boolean;
  readonly password: string;
}

const emptyRecipe: ImportRecipe = { mode: "merge", checked: new Set(), copies: new Set(), importSecrets: false, password: "" };
const emptySource: ImportSource = { items: [], rows: new Map(), destination: new Map(), encrypted: false };

async function readImportSource(file: File): Promise<{ source: ImportSource; preview: InstallPreview }> {
  // Without the recipe, the preview gives the archive's original rows, before copies and removals.
  const [{ items: localItems }, preview] = await Promise.all([installationInventory(), installationImport(file, {})]);
  return {
    source: {
      items: preview.items, encrypted: preview.encrypted,
      rows: new Map(preview.rows.map((row) => [row.key, row])),
      destination: new Map(localItems.map((item) => [item.key, item])),
    },
    preview,
  };
}

function satisfied(source: ImportSource): ReadonlySet<string> {
  return new Set([...source.destination.keys()].filter((key) => !source.rows.has(key) || source.rows.get(key)?.status === "identical"));
}

function removalCandidates(source: ImportSource, recipe: ImportRecipe): InstallItem[] {
  if (recipe.mode === "merge") return [];
  const kinds = new Set(source.items.map((item) => item.kind));
  // An absent category could have been excluded at export. It cannot produce removals by itself.
  return [...source.destination.values()].filter((item) =>
    kinds.has(item.kind) && !source.rows.has(item.key) && canRemoveInstallItem(item) && (item.kind !== "secret" || recipe.importSecrets));
}

function importSelection(source: ImportSource, recipe: ImportRecipe) {
  const removals = removalCandidates(source, recipe);
  const conflicts = source.items.filter((item) => recipe.mode === "merge" && recipe.checked.has(item.key) && ["show", "venue"].includes(item.kind) && source.rows.get(item.key)?.status === "different");
  const copies = new Set(conflicts.filter((item) => recipe.copies.has(item.key)).map((item) => item.key));
  const rows = new Map(source.rows);
  // An otherwise identical show or definition can be imported with a venue copied to a new id.
  for (const item of source.items) {
    const row = rows.get(item.key);
    const copyVenue = item.kind === "show" ? item.dependencies.some((key) => copies.has(key) && key.startsWith("venues/"))
      : item.kind === "definition" && copies.has(item.key.split("/").slice(0, 2).join("/"));
    if (copyVenue && row?.status === "identical") rows.set(item.key, { ...row, status: item.kind === "show" ? "different" : "new" });
  }
  const state = { rows, destination: source.destination, removals, importSecrets: recipe.importSecrets };
  const chosenRemovals = removals.filter((item) => recipe.checked.has(removalKey(item.key)));
  const removedKeys = new Set(chosenRemovals.map((item) => item.key));
  const available = new Set([...satisfied(source)].filter((key) => !removedKeys.has(key)));
  const needsPassword = source.encrypted && source.items.some((item) => item.kind === "secret" && recipe.checked.has(item.key));
  const options: Partial<InstallOptions> = {
    selected: [...[...recipe.checked].filter((key) => source.rows.has(key)), ...removedKeys].sort(),
    mode: recipe.mode, replaceKinds: [...new Set(chosenRemovals.map((item) => item.kind))].sort(), copies: [...copies].sort(),
    importSecrets: recipe.importSecrets, password: needsPassword ? recipe.password : undefined,
  };
  return { removals, conflicts, copies, state, available, needsPassword, options };
}

function sameConflictStatuses(source: ImportSource, preview: InstallPreview, copies: ReadonlySet<string>): boolean {
  const planned = new Map(preview.rows.filter(row => row.status !== "removed").map(row => [row.key, row.status]));
  return source.items.every(item => {
    if (item.kind !== "show" && item.kind !== "venue") return true;
    const before = source.rows.get(item.key)?.status;
    const after = planned.get(item.key);
    // The plan can mark an identical show different just to attach it to the copied venue.
    return before === after || (item.kind === "show" && before === "identical" && after === "different" && item.dependencies.some(key => copies.has(key)));
  });
}

function InstallationImport({ onClose }: { onClose: () => void }): ReactElement {
  const text = useT();
  const t = text.installation;
  const [file, setFile] = useState<File>();
  const [source, setSource] = useState<ImportSource>();
  const [recipe, setRecipe] = useState<ImportRecipe>(emptyRecipe);
  const [verified, setVerified] = useState<{ recipe: ImportRecipe; preview: InstallPreview }>();
  const [applied, setApplied] = useState<InstallPreview & { backup?: string }>();
  const [busy, setBusy] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "error"; message: string; reverify?: boolean } | { kind: "noChanges" }>();
  const verifyButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const currentPreview = verified?.recipe === recipe ? verified.preview : undefined;
  useLayoutEffect(() => {
    if (busy) return;
    if (feedback?.kind === "noChanges") cancelButton.current?.focus();
    else if (feedback?.reverify) verifyButton.current?.focus();
  }, [busy, feedback]);
  const close = () => { if (!busy) { if (applied) location.reload(); else onClose(); } };
  const pick = async (nextFile: File) => {
    setFile(nextFile);
    setSource(undefined);
    setRecipe(emptyRecipe);
    setVerified(undefined);
    setRecovering(false);
    setFeedback(undefined);
    setBusy(true);
    try {
      const { source: initial, preview } = await readImportSource(nextFile);
      const nodes = installTree(initial.items, t, { ...initial, removals: [], importSecrets: false });
      const initialKeys = new Set(preview.rows.filter((row) => row.selected).map((row) => row.key));
      const checked = completeTreeSelection(nodes, initialKeys, satisfied(initial));
      const first = { ...emptyRecipe, checked };
      setSource(initial);
      setRecipe(first);
      if (initialKeys.size === checked.size && [...checked].every((key) => initialKeys.has(key))) setVerified({ recipe: first, preview });
    } catch (e) {
      setFeedback({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const { removals, conflicts, copies, state, available, needsPassword, options } = importSelection(source ?? emptySource, recipe);
  const tree = source ? installTree(source.items, t, state) : [];
  const hasSecrets = source?.items.some((item) => item.kind === "secret") ?? false;

  const changeMode = (mode: ImportRecipe["mode"]) => {
    const checked = new Set([...recipe.checked].filter((key) => source?.rows.has(key)));
    setRecipe({ ...recipe, mode, copies: new Set(), checked });
  };
  const changeSecrets = (importSecrets: boolean) => {
    if (!source) return;
    const secretKeys = new Set([
      ...source.items.filter((item) => item.kind === "secret").map((item) => item.key),
      ...removals.filter((item) => item.kind === "secret").map((item) => removalKey(item.key)),
    ]);
    const checked = importSecrets
      ? new CheckTreeModel(installTree(source.items, t, { ...state, importSecrets }), available).toggle(secretBranch, recipe.checked)
      : new Set([...recipe.checked].filter((key) => !secretKeys.has(key)));
    setRecipe({ ...recipe, importSecrets, checked, password: "" });
  };
  const transfer = async (apply: boolean) => {
    if (!file) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      let refreshed: ImportSource | undefined;
      let reviewedRecipe = recipe;
      if (!apply && recovering) {
        const { source: fresh } = await readImportSource(file);
        refreshed = fresh;
        const freshState = importSelection(fresh, recipe).state;
        const selectable = new CheckTreeModel(installTree(fresh.items, t, freshState)).selection(recipe.checked).states;
        reviewedRecipe = {
          ...recipe,
          checked: new Set([...recipe.checked].filter((key) => selectable.has(key))),
          copies: new Set([...recipe.copies].filter((key) => fresh.rows.get(key)?.status === "different")),
        };
        setSource(fresh);
        setRecipe(reviewedRecipe);
        if (reviewedRecipe.checked.size === 0) {
          setFeedback({ kind: "noChanges" });
          return;
        }
        if (JSON.stringify(importSelection(fresh, reviewedRecipe).options) !== JSON.stringify(options)) {
          setFeedback({ kind: "error", message: t.verifyAdjusted, reverify: true });
          return;
        }
      }
      const preview = await installationImport(file, options, apply);
      if (apply) setApplied(preview);
      else if (refreshed && !sameConflictStatuses(refreshed, preview, copies)) setFeedback({ kind: "error", message: t.verifyAdjusted, reverify: true });
      else setVerified({ recipe: reviewedRecipe, preview });
    } catch (e) {
      if (apply) {
        setVerified(undefined);
        setRecovering(true);
      }
      setFeedback({ kind: "error", message: e instanceof Error ? e.message : String(e), reverify: apply || recovering });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label={t.importTitle} className="installation-dialog" onClose={close}>
      <h2>{t.importTitle}</h2>
      {applied ? (
        <>
          <p role="status">{t.completed}</p>
          {applied.backup && <p>{t.backup} <code>{applied.backup.split(/[\\/]/).at(-1)}</code></p>}
          <InstallMessages preview={applied} applied />
          <button type="button" className="primary" autoFocus onClick={close}>{text.close}</button>
        </>
      ) : (
        <>
          <div className="field installation-file">
            <span>{t.file}</span>
            <FilePicker accept=".lightinstall" inputLabel={t.file} disabled={busy} onFiles={([next]) => void pick(next!)}>⤒ {t.chooseFile}</FilePicker>
            <code>{file?.name ?? t.noFileChosen}</code>
          </div>
          {source && (
            <>
              <fieldset className="installation-mode" disabled={busy}>
                <legend>{t.mode}</legend>
                <SegmentedRadio label={t.mode} value={recipe.mode} options={[{ value: "merge", label: t.merge }, { value: "replace", label: t.replace }]} onChange={changeMode} />
                {recipe.mode === "replace" && <p className="hint">{t.replaceHelp}</p>}
              </fieldset>
              {hasSecrets && (
                <label className="inline installation-secrets">
                  <input type="checkbox" checked={recipe.importSecrets} disabled={busy} onChange={(event) => changeSecrets(event.target.checked)} /> {t.importSecrets}
                </label>
              )}
              {!recipe.importSecrets && source.items.some((item) => item.kind === "user" && recipe.checked.has(item.key)) && <p className="hint">{t.unpinned}</p>}
              {needsPassword && (
                <label className="field installation-password">
                  <span>{t.password}</span>
                  <input type="password" autoComplete="current-password" value={recipe.password} maxLength={1024} disabled={busy} onChange={(event) => setRecipe({ ...recipe, password: event.target.value })} />
                </label>
              )}
              <CheckTree label={t.contents} nodes={tree} checked={recipe.checked} satisfiedDependencies={available} onChange={(checked) => { if (!busy) setRecipe({ ...recipe, checked }); }} messages={installTreeMessages(t)} />
              {conflicts.length > 0 && (
                <fieldset className="installation-conflicts" disabled={busy}>
                  <legend>{t.conflictTitle}</legend>
                  {conflicts.map((item) => (
                    <label key={item.key} className="installation-conflict">
                      <span>{installItemLabel(item, t)}</span>
                      <select value={copies.has(item.key) ? "copy" : "replace"} onChange={(event) => {
                        const next = new Set(recipe.copies);
                        if (event.target.value === "copy") next.add(item.key);
                        else next.delete(item.key);
                        setRecipe({ ...recipe, copies: next });
                      }}>
                        <option value="replace">{t.replace}</option>
                        <option value="copy">{t.copy}</option>
                      </select>
                    </label>
                  ))}
                </fieldset>
              )}
              {currentPreview && <InstallMessages preview={currentPreview} />}
            </>
          )}
          {feedback?.kind === "error" && <p role="alert" className="error">{feedback.message}</p>}
          {feedback?.kind === "noChanges" && recipe.checked.size === 0 && <p role="status" className="hint">{source && source.rows.size > 0 && [...source.rows.values()].every((row) => row.status === "identical") ? t.allIdentical : t.noChanges}</p>}
          {busy && <p role="status">{text.loading}</p>}
          <div className="row installation-actions">
            <button ref={cancelButton} type="button" onClick={close} disabled={busy}>{text.cancel}</button>
            {source && (currentPreview ? (
              <button type="button" className="primary" disabled={busy || currentPreview.errors.length > 0 || !currentPreview.rows.some((row) => row.selected)} onClick={() => void transfer(true)}>{t.import}</button>
            ) : (
              <button ref={verifyButton} type="button" className="primary" disabled={busy || recipe.checked.size === 0 || (needsPassword && !recipe.password)} onClick={() => void transfer(false)}>{t.verify}</button>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

function InstallMessages({ preview, applied }: { preview: InstallPreview; applied?: boolean }): ReactElement {
  const t = useT().installation;
  const modified = preview.rows.filter((row) => row.selected);
  const redirected = modified.filter((row) => row.target !== row.key);
  const labels = new Map(preview.items.map((item) => [item.key, installItemLabel(item, t)]));
  return (
    <section className="installation-preview" aria-label={t.preview}>
      {preview.errors.length > 0 && <ul className="error" role="alert">{preview.errors.map((error) => <li key={error}>{error}</li>)}</ul>}
      {preview.warnings.length > 0 && <ul className="installation-warning" role="status">{preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
      {redirected.length > 0 && <ul>{redirected.map(({ key, target }) => <li key={key}>{labels.get(key)} → <code>{target}</code></li>)}</ul>}
      {modified.length === 0 && <p className="hint">{preview.rows.length > 0 && preview.rows.every((row) => row.status === "identical") ? t.allIdentical : t.noChanges}</p>}
      {modified.length > 0 && preview.errors.length === 0 && !applied && <p className="hint">{t.beforeApply}</p>}
    </section>
  );
}

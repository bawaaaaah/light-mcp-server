import "../lieu.css";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { ApiError, cmd, switchingShow } from "../api";
import { useT } from "../i18n-context";
import { quoted } from "../typography";
import { fileBase64 } from "../file-base64";
import { FilePicker } from "../components/FilePicker";
import { Modal } from "../components/Modal";
import { PageMessage, note, type PageNote } from "../components/PageMessage";
import { ReviewContents, SharedSaveChoice, type ImportChange } from "../components/DefinitionEditor";
import { requestWithConfirmations } from "../definition-review";
import type { AddedDefinition } from "../../../src/plugins/light/commands/library-commands";
import { sameMigrationOptions, type MigrationOptions } from "../components/DefinitionMigrationPreview";

interface Proposal {
  applied: boolean;
  report: { converted: string[]; warnings: string[]; missingDefinitions?: string[] };
  counts: Record<string, number>;
  collisions?: string[];
  conflicts?: string[];
  otherWorkspace?: string;
  merged?: Record<string, { added: number; updated: number; unchanged: number; kept: string[]; toCheck: string[] }>;
}
interface Rebuild {
  saved: boolean;
  rebuilt: number;
  total: number;
  results: { id: string; name: string; recognised: string; fidelity: number; accepted: boolean; reason: string }[];
}
interface Selftest {
  total: number;
  passed: number;
  failed: { mapping: string; label: string; reason: string }[];
  untested: { mapping: string; label: string; reason: string }[];
  exclusivity: { group: string; ok: boolean; detail?: string }[];
  latencyMs: { p50: number; max: number };
  cadence?: { bpm: number; looks: { look: string; expectedMs: number; measuredMs?: number; ok: boolean; detail?: string }[] };
}

type Target = "open" | "new";
interface DefinitionResult {
  file: string;
  ok: boolean;
  detail: string;
  /** A definition refused because another file of that name, or of that model, differs: « Remplacer » opens its plan. */
  retry?: File;
  /** The file name the definition goes under, when typed (« Ajouter sous le nom… »): « Remplacer » then targets it. */
  as?: string;
  /** A file of that name holds another model in service: only « Ajouter sous le nom… » is offered. */
  rename?: File;
}
/** A « Remplacer » plan (`fixture.definition.add` with dryRun): the definition editor's, and whether anything uses the file. */
type ReplacePlan = Extract<AddedDefinition, { outcome: "replace" }>;
/** The result of an import into a new show, kept across the reload that opening it causes. */
const LAST_IMPORT = "lastImport";

/**
 * Guided QLC+ import: 1. fixture definitions (.qxf), 2. the workspace (.qxw) into the open show or a
 * new show of its own, proposal then apply, 3. rebuild into techniques, 4. self-test.
 */
export function ImportPage(): ReactElement {
  const t = useT();
  const [xml, setXml] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [target, setTarget] = useState<Target>("open");
  const [newShow, setNewShow] = useState({ name: "", venue: "new" as "new" | "current" });
  const [openShow, setOpenShow] = useState("");
  const [definitions, setDefinitions] = useState<number | null>(null);
  const [added, setAdded] = useState<DefinitionResult[]>([]);
  /** An import into a new show reloads the page: its report and message come back from here, once. */
  const [kept] = useState<{ proposal: Proposal; done?: string } | null>(() => {
    try {
      const saved = sessionStorage.getItem(LAST_IMPORT);
      return saved ? (JSON.parse(saved) as { proposal: Proposal; done?: string }) : null;
    } catch {
      return null;
    }
  });
  // forgotten once the page is shown: a render React drops (Suspense) must not consume it
  useEffect(() => {
    try {
      sessionStorage.removeItem(LAST_IMPORT);
    } catch {
      /* storage unavailable */
    }
  }, []);
  const [done] = useState(kept?.done ?? "");
  const [proposal, setProposal] = useState<Proposal | null>(kept?.proposal ?? null);
  const [selftest, setSelftest] = useState<Selftest | null>(null);
  const [rebuild, setRebuild] = useState<Rebuild | null>(null);
  /** What the page says after an action, in view wherever the action was (a failure, or what was done). */
  const [message, setMessage] = useState<PageNote | null>(null);
  const setError = useCallback((text: string) => setMessage(note("error", text)), []);
  const closeMessage = useCallback(() => setMessage(null), []);
  const [withCadence, setWithCadence] = useState(false);
  const [running, setRunning] = useState(false);

  const loadLibrary = () => void cmd<unknown[]>("venue.library").then((l) => setDefinitions(l.length), () => undefined);
  useEffect(() => {
    loadLibrary();
    void cmd<{ name: string; active: boolean }[]>("show.list").then((l) => setOpenShow(l.find((x) => x.active)?.name ?? ""), () => undefined);
  }, []);

  const propose = async (text: string) => {
    setError("");
    try {
      setProposal(await cmd<Proposal>("import.qxw", { xml: text }));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const pick = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setXml(text);
    setFileName(file.name);
    setNewShow((n) => ({ ...n, name: n.name || file.name.replace(/\.qxw$/i, "") }));
    await propose(text);
  };
  /** What an added definition says: its model, and that nothing was written when the library already had it the same (T40). */
  const addedDetail = (r: AddedDefinition) => `${r.manufacturer} ${r.model}${r.outcome === "unchanged" ? ` — ${t.libraryPage.alreadyThere.replace("{file}", () => r.file)}` : ""}`;
  /** The definition « Remplacer » is asked for: its plan opens in a window. */
  const [replacing, setReplacing] = useState<{ file: File; as?: string } | null>(null);
  /** The file name typed for « Ajouter sous le nom… », per refused file. */
  const [renames, setRenames] = useState<Record<string, string>>({});
  const addOne = async (f: File, name = f.name): Promise<DefinitionResult> => {
    try {
      const r = await cmd<AddedDefinition>("fixture.definition.add", { name, base64: await fileBase64(f) });
      // the file name really written (a name typed is made plain, an identical model keeps its own file)
      return { file: f.name, ok: true, detail: name === f.name ? addedDetail(r) : `${addedDetail(r)} (${r.file})` };
    } catch (e) {
      const detail = e instanceof ApiError ? e.detail : undefined;
      // another model in service under that file name, or a file the library cannot read: never replaced, added under another name instead
      if (detail?.otherModel || detail?.unreadable) return { file: f.name, ok: false, detail: (e as Error).message, rename: f };
      return { file: f.name, ok: false, detail: (e as Error).message, ...(detail?.exists ? { retry: f, ...(name !== f.name ? { as: name } : {}) } : {}) };
    }
  };
  const addDefinitions = async (files: File[]) => {
    const results: DefinitionResult[] = [];
    for (const f of files) results.push(await addOne(f));
    setAdded(results);
    loadLibrary();
    if (xml) await propose(xml); // the proposal now sees them
  };
  const addUnder = async (f: File) => {
    const name = (renames[f.name] ?? "").trim();
    if (!name) return;
    const r = await addOne(f, name.toLowerCase().endsWith(".qxf") ? name : `${name}.qxf`);
    setAdded((rows) => rows.map((a) => (a.rename === f ? { ...r, file: f.name } : a)));
    loadLibrary();
  };
  /** After « Remplacer »: the row says what was written, where the old version went, and who else got it. */
  const replaced = (f: File, r: AddedDefinition) => {
    const written = r.outcome === "replace" ? r : undefined;
    const parts = [
      `${addedDetail(r)} (${r.file})`,
      written?.previous ? t.libraryPage.replacedKept : "",
      written?.created ? t.libraryPage.copyCreated : "",
      written?.sharedUnchanged ? t.libraryPage.sharedUnchanged : "",
      written?.otherVenues.length && !written.created ? t.libraryPage.replacedFor.replace("{list}", () => written.otherVenues.map((v) => `${v.name} (${v.fixtures.join(", ")})`).join(", ")) : "",
    ].filter(Boolean);
    setAdded((rows) => rows.map((a) => (a.retry === f ? { file: f.name, ok: true, detail: parts.join(" ; ") } : a)));
    setReplacing(null);
    // the window gone, the keyboard goes back to the line it was about (never left on the page's body)
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.added-definitions li[data-file="${CSS.escape(f.name)}"]`)?.focus());
    loadLibrary();
    if (xml) void propose(xml);
  };
  const apply = () => {
    if (!xml) return;
    if (target === "open") {
      void cmd<Proposal>("import.qxw", { xml, apply: true }).then(setProposal, (e: Error) => setError(e.message));
      return;
    }
    // the report is kept before the reload onto the new show (switchingShow holds the app's own)
    void switchingShow(() => cmd<{ name: string; imported: Proposal }>("show.create", { name: newShow.name.trim(), venue: newShow.venue, qxw: xml })).then(
      (r) => {
        try {
          sessionStorage.setItem(LAST_IMPORT, JSON.stringify({ proposal: r.imported, done: `${t.importNewShowDone} ${r.name}` }));
        } catch {
          /* storage unavailable: the report is only lost */
        }
        location.reload();
      },
      (e: Error) => setError(e.message),
    );
  };
  const missing = proposal?.report.missingDefinitions ?? [];
  const blocked = target === "open" && Boolean(proposal?.otherWorkspace);

  return (
    <div className="import">
      <PageMessage message={message} onClose={closeMessage} />
      <section className="step">
        <h2>1. {t.importDefinitions}</h2>
        <p className="hint">{t.importDefinitionsHelp}</p>
        <div className="row">
          <span>
            {definitions === null ? `… ${t.definitionsInLibrary}` : definitions === 1 ? t.libraryPage.definitionsOne : t.libraryPage.definitionsMany.replace("{n}", String(definitions))}
          </span>
          <FilePicker accept=".qxf" multiple onFiles={(files) => void addDefinitions(files)}>
            ⤒ {t.addQxf}
          </FilePicker>
        </div>
        {added.length > 0 && (
          <ul className="added-definitions">
            {added.map((a) => (
              <li key={a.file} className={a.ok ? "" : "error"} data-file={a.file} tabIndex={-1}>
                {a.ok ? "✔" : "✖"} {a.file}{t.colon} {a.detail}
                {a.retry && (
                  <button type="button" onClick={() => setReplacing({ file: a.retry!, ...(a.as ? { as: a.as } : {}) })}>
                    {t.replaceDefinition}
                  </button>
                )}
                {a.rename && (
                  <span className="add-under">
                    <input
                      aria-label={`${t.libraryPage.addUnder} (${a.file})`}
                      placeholder={a.file.replace(/\.qxf$/i, "-2.qxf")}
                      value={renames[a.file] ?? ""}
                      onChange={(e) => setRenames({ ...renames, [a.file]: e.target.value })}
                      onKeyDown={(e) => e.key === "Enter" && void addUnder(a.rename!)}
                    />
                    <button type="button" disabled={!(renames[a.file] ?? "").trim()} onClick={() => void addUnder(a.rename!)}>
                      {t.libraryPage.addIt}
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {replacing && <ReplaceDialog file={replacing.file} name={replacing.as} onClose={() => setReplacing(null)} onDone={(r) => replaced(replacing.file, r)} />}

      <section className="step">
        <h2>2. {t.importTitle}</h2>
        <p className="hint">{t.importHelp}</p>
        <div className="row">
          <FilePicker accept=".qxw" primary onFiles={([file]) => void pick(file)}>
            ⤒ {t.chooseQxw}
          </FilePicker>
          {fileName && <code>{fileName}</code>}
        </div>
        <fieldset className="import-target">
          <legend>{t.importInto}</legend>
          <label className="inline">
            <input type="radio" name="target" checked={target === "open"} onChange={() => setTarget("open")} /> {t.intoOpenShow} {quoted(t, openShow)}
          </label>
          <label className="inline">
            <input type="radio" name="target" checked={target === "new"} onChange={() => setTarget("new")} /> {t.intoNewShow}
          </label>
          {target === "new" && (
            <div className="row">
              <input aria-label={t.showName} placeholder={t.showName} value={newShow.name} onChange={(e) => setNewShow({ ...newShow, name: e.target.value })} />
              <select aria-label={t.venue} value={newShow.venue} onChange={(e) => setNewShow({ ...newShow, venue: e.target.value as "new" | "current" })}>
                <option value="new">{t.newShowVenueNew}</option>
                <option value="current">{t.newShowVenueSame}</option>
              </select>
            </div>
          )}
        </fieldset>
        {done && <p className="hint">✔ {done}</p>}
        {proposal && (
          <div className="report">
            <h3>{proposal.applied ? "✔" : t.dryRun}</h3>
            <ul>
              {proposal.report.converted.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
            {proposal.report.warnings.length > 0 && (
              <>
                <h3>{t.warnings}</h3>
                <ul className="warnings">
                  {proposal.report.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </>
            )}
            {(proposal.conflicts?.length ?? 0) + (proposal.collisions?.length ?? 0) > 0 && (
              <>
                <h3>{t.noteConflicts}</h3>
                <ul className="warnings">
                  {[...(proposal.conflicts ?? []), ...(proposal.collisions ?? [])].map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </>
            )}
            {proposal.merged && (
              <>
                <h3>{t.reimport}</h3>
                <table className="merged">
                  <tbody>
                    {Object.entries(proposal.merged)
                      .filter(([, m]) => m.added + m.updated + m.unchanged + m.kept.length + m.toCheck.length > 0)
                      .map(([name, m]) => (
                        <tr key={name}>
                          <td>{t.importCollections[name as keyof typeof t.importCollections] ?? name}</td>
                          <td>
                            +{m.added} · ~{m.updated} · ={m.unchanged}
                          </td>
                          <td>
                            {m.kept.length > 0 && (
                              <small>
                                {t.keptByHand}{t.colon} {m.kept.join(", ")}
                              </small>
                            )}{" "}
                            {m.toCheck.length > 0 && (
                              <small className="warn">
                                {t.toCheck}{t.colon} {m.toCheck.join(", ")}
                              </small>
                            )}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </>
            )}
            {missing.length > 0 && (
              <p className="warn">
                {t.missingDefinitionsHint} <small>({missing.join(", ")})</small>
              </p>
            )}
            {blocked && (
              <p className="error">
                ⚠ {proposal.otherWorkspace}{" "}
                <button onClick={() => setTarget("new")}>{t.useNewShow}</button>
              </p>
            )}
            {!proposal.applied && xml && (
              <button className="primary" disabled={blocked || (target === "new" && !newShow.name.trim())} onClick={apply}>
                {target === "new" ? t.createAndImport : t.apply}
              </button>
            )}
          </div>
        )}
      </section>
      <section className="step">
        <h2>3. {t.rebuild}</h2>
        <p className="hint">{t.rebuildHelp}</p>
        <button onClick={() => void cmd<Rebuild>("look.rebuild").then(setRebuild).catch((e: Error) => setError(e.message))}>{t.dryRun}</button>
        {rebuild && !rebuild.saved && rebuild.rebuilt > 0 && (
          <button className="primary" onClick={() => void cmd<Rebuild>("look.rebuild", { save: true }).then(setRebuild).catch((e: Error) => setError(e.message))}>
            {t.apply} ({rebuild.rebuilt})
          </button>
        )}
        {rebuild && (
          <div className="report">
            <p>
              {rebuild.rebuilt}/{rebuild.total}
            </p>
            <table>
              <tbody>
                {rebuild.results.map((r) => (
                  <tr key={r.id} className={r.accepted ? "" : "muted"}>
                    <td>{r.name}</td>
                    <td>{r.recognised}</td>
                    <td>{Math.round(r.fidelity * 100)} %</td>
                    <td>{r.accepted ? "✔" : r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="step">
        <h2>4. {t.selftest}</h2>
        <div className="row">
          <button
            disabled={running}
            onClick={() => {
              setRunning(true);
              void cmd<Selftest>("selftest.run", { cadence: withCadence })
                .then(setSelftest)
                .catch((e: Error) => setError(e.message))
                .finally(() => setRunning(false));
            }}
          >
            {running ? "…" : t.runSelftest}
          </button>
          <label className="row check">
            <input type="checkbox" checked={withCadence} onChange={(e) => setWithCadence(e.target.checked)} />
            <span>{t.measureCadence}</span>
          </label>
        </div>
        {selftest && (
          <div className="report">
            <p>
              {selftest.passed}/{selftest.total} {t.passed} · {selftest.latencyMs.p50} ms (max {selftest.latencyMs.max} ms)
            </p>
            <ul className="warnings">
              {selftest.failed.map((f) => (
                <li key={f.mapping}>
                  {f.label || f.mapping}{t.colon} {f.reason}
                </li>
              ))}
              {selftest.untested.map((u) => (
                <li key={u.mapping}>
                  {u.label || u.mapping}{t.colon} {u.reason}
                </li>
              ))}
              {selftest.exclusivity
                .filter((e) => !e.ok)
                .map((e) => (
                  <li key={e.group}>
                    {e.group}{t.colon} {e.detail}
                  </li>
                ))}
            </ul>
            {selftest.cadence && (
              <table className="cadence">
                <caption>
                  {t.cadence} · {selftest.cadence.bpm} BPM · {selftest.cadence.looks.filter((c) => c.ok).length}/{selftest.cadence.looks.length}
                </caption>
                <tbody>
                  {selftest.cadence.looks.map((c) => (
                    <tr key={c.look} className={c.ok ? "" : "error"}>
                      <td>{c.ok ? "✔" : "✖"}</td>
                      <td>{c.look}</td>
                      <td>
                        {c.measuredMs ?? "—"} / {c.expectedMs} ms
                      </td>
                      <td>
                        <small>{c.detail}</small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * « Remplacer » (decision of 2026-12-02): the definition editor's plan for the file it takes the place of
 * (fixture.definition.add dry run). A definition in use asks « Modifier pour tous » or « Copie pour ce lieu » when it is
 * shared, then shows the fixtures and venues touched, the DMX report and the venue settings carried over or lost; the
 * yes sends back its token. A definition nobody uses is replaced directly; the old version stays in its history.
 */
function ReplaceDialog({ file, name = file.name, onClose, onDone }: { file: File; /** the file name it goes under (typed) */ name?: string; onClose: () => void; onDone: (r: AddedDefinition) => void }): ReactElement {
  const t = useT();
  const l = t.libraryPage;
  type Args = ImportChange["args"];
  const [review, setReview] = useState<{ args: Args; applied: MigrationOptions; plan: ReplacePlan }>();
  const [choosing, setChoosing] = useState<Args>();
  const [options, setOptions] = useState<MigrationOptions>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const previewTitle = useRef<HTMLHeadingElement>(null);
  const work = (task: () => Promise<void>) => {
    setBusy(true);
    setError("");
    void task().catch((e: Error) => setError(e.message)).finally(() => setBusy(false));
  };
  const showPlan = async (args: Args, applied: MigrationOptions = {}) => {
    const plain = { name: args.name, base64: args.base64 };
    const ask = async (chosen: MigrationOptions) => {
      const plan = await cmd<AddedDefinition>("fixture.definition.add", { ...args, ...chosen, replace: true, dryRun: true });
      if (plan.outcome === "replace") return plan;
      setChoosing(undefined);
      setReview(undefined);
      throw new Error(plan.outcome === "unchanged" ? l.alreadyThere.replace("{file}", () => plan.file) : l.importGone.replace("{file}", () => plan.file));
    };
    // the editor's rule: confirmations given on another plan are dropped, the mode mapping kept
    const reviewed = await requestWithConfirmations(ask, applied, review?.plan);
    if (!reviewed) return;
    // a shared definition in use: the scope is chosen first, as in the editor
    if (reviewed.plan.inUse && reviewed.plan.requiresEveryone && !args.everyone && !args.copy) {
      setChoosing(plain);
      setReview(undefined);
      return;
    }
    setChoosing(undefined);
    setReview({ args, applied: reviewed.options, plan: reviewed.plan });
    setOptions(reviewed.options);
    requestAnimationFrame(() => previewTitle.current?.focus());
  };
  const request = (args: Args, applied: MigrationOptions = {}) => work(() => showPlan(args, applied));
  useEffect(() => {
    void fileBase64(file).then((base64) => request({ name, base64 }), (e: Error) => {
      setError(e.message);
      setBusy(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per file
  }, [file, name]);
  const pending = review && !sameMigrationOptions(options, review.applied);
  const go = () => {
    if (!review) return;
    work(async () => {
      try {
        onDone(await cmd<AddedDefinition>("fixture.definition.add", { ...review.args, ...review.applied, replace: true, token: review.plan.token }));
      } catch (e) {
        if (!(e instanceof ApiError && e.detail?.stale)) throw e;
        // the file, the patch or a venue changed since the preview: shown again with a new token, the mode mapping kept
        await showPlan(review.args, { modeMap: review.applied.modeMap });
        throw new Error(l.importStalePlan);
      }
    });
  };
  /** A blocked « pour tous » offers the copy for this venue next to its blocks, as in the editor. */
  const copyInstead = review && review.plan.inUse && review.plan.folder === "shared" && !review.args.copy
    ? () => request({ name: review.args.name, base64: review.args.base64, copy: true }) : undefined;
  /** Back to the choice of scope, as the editor goes back from its preview. */
  const backToChoice = review && (review.args.everyone || review.args.copy) ? () => {
    setReview(undefined);
    setError("");
    setChoosing({ name: review.args.name, base64: review.args.base64 });
  } : undefined;
  const title = l.importReplaceTitle.replace("{file}", () => name);
  return (
    <Modal label={title} className="narrow library-dialog" onClose={onClose}>
      <h3>{title}</h3>
      {busy && !review && !choosing && <p role="status">{t.loading}</p>}
      {choosing && <SharedSaveChoice busy={busy} title={l.importChoiceTitle} help={l.importChoiceHelp}
        onEveryone={() => request({ ...choosing, everyone: true })} onCopy={() => request({ ...choosing, copy: true })} />}
      {review && (
        <section aria-labelledby="import-replace-preview">
          <h4 id="import-replace-preview" ref={previewTitle} tabIndex={-1}>{review.args.copy ? l.importCopyPreviewTitle : l.importPreviewTitle}</h4>
          {!review.plan.inUse && <p className="hint">{l.importOldToHistory}</p>}
          <ReviewContents review={{ change: { kind: "import", args: review.args, migrationOptions: review.applied }, plan: review.plan }} versions={[]} images={new Map()}
            migrationOptions={options} busy={busy} onMigrationOptions={setOptions} onCopy={copyInstead} />
        </section>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button onClick={onClose}>{t.cancel}</button>
        {backToChoice && <button type="button" className="ghost" disabled={busy} onClick={backToChoice}>{l.importBackToChoice}</button>}
        {review && pending ? (
          <button className="primary" disabled={busy} onClick={() => request(review.args, options)}>
            {t.definitionMigration.review}
          </button>
        ) : (
          <button className="primary" disabled={busy || !review || review.plan.blockers.length > 0} onClick={go}>
            {l.importReplaceIt}
          </button>
        )}
      </div>
    </Modal>
  );
}

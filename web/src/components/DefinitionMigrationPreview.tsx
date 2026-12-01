import { useId, type ReactElement } from "react";
import type { DefinitionMigrationReport } from "../../../src/plugins/light/commands/library-edit-commands";
import type { FixtureCarried } from "../../../src/plugins/light/venue/mode-change";
import { useT } from "../i18n-context";
import "./DefinitionMigrationPreview.css";

export interface MigrationOptions {
  modeMap?: Record<string, string>;
  force?: boolean;
  confirmLosses?: boolean;
  confirmShared?: boolean;
  /** The venue settings listed as no longer applying. */
  confirmCorrections?: boolean;
}

export function sameMigrationOptions(a: MigrationOptions, b?: MigrationOptions): boolean {
  const first = new Map(Object.entries(a.modeMap ?? {}));
  const second = new Map(Object.entries(b?.modeMap ?? {}));
  return !!a.confirmLosses === !!b?.confirmLosses && !!a.force === !!b?.force && !!a.confirmShared === !!b?.confirmShared && !!a.confirmCorrections === !!b?.confirmCorrections && first.size === second.size &&
    [...first].every(([from, to]) => second.get(from) === to);
}

export function hasMigrationReport(report: DefinitionMigrationReport | undefined): report is DefinitionMigrationReport {
  return Boolean(report && (report.fixtures.length || report.aliasModes.length || report.unreadable.length));
}

export function DefinitionMigrationPreview({ report, sharedShows, options, appliedOptions, disabled, onChange }: {
  report: DefinitionMigrationReport;
  sharedShows: readonly { id: string; name: string }[];
  options: MigrationOptions;
  appliedOptions?: MigrationOptions;
  disabled: boolean;
  onChange: (options: MigrationOptions) => void;
}): ReactElement {
  const t = useT().definitionMigration;
  const headingId = useId();
  const mapping = new Map(Object.entries(options.modeMap ?? {}));
  const mappingNames = [...new Set([...report.mappingRequired, ...Object.keys(appliedOptions?.modeMap ?? {}), ...mapping.keys()])];
  const shows = report.shows.filter(({ carried, emptied }) => carried.length || emptied.length);
  const fixtures = new Map(report.fixtures.map((fixture) => [fixture.id, fixture.name]));
  const beyond = [...report.beyond, ...report.beyondReferences];
  const sameMapping = sameMigrationOptions({ modeMap: options.modeMap }, { modeMap: appliedOptions?.modeMap });
  const canConfirm = report.canConfirm && sameMapping;
  const changeMode = (from: string, to: string) => {
    if (to) mapping.set(from, to);
    else mapping.delete(from);
    onChange({ modeMap: Object.fromEntries(mapping) });
  };
  const position = (from: string | number, to?: string | number) => to === undefined
    ? t.loss.replace("{from}", () => String(from))
    : t.move.replace("{from}", () => String(from)).replace("{to}", () => String(to));
  const address = (universe: number, from: number, to: number) =>
    `${t.universe.replace("{n}", String(universe))} · ${from === to ? from : `${from}–${to}`}`;
  return (
    <section className="qxf-migration qxf-subsection" aria-labelledby={headingId}>
      <h4 id={headingId}>{t.title}</h4>
      {mappingNames.length > 0 && (
        <fieldset className="qxf-migration-options" disabled={disabled}>
          <legend>{t.replacementModes}</legend>
          {mappingNames.map((name) => (
            <label key={name} className="field">
              <span>{t.replacementFor.replace("{mode}", () => name)}</span>
              <select value={mapping.get(name) ?? ""} onChange={(event) => changeMode(name, event.currentTarget.value)}>
                <option value="">{t.chooseMode}</option>
                {report.modes.map((mode, index) => <option key={`${mode}-${index}`} value={mode}>{mode}</option>)}
              </select>
            </label>
          ))}
        </fieldset>
      )}
      {report.fixtures.length > 0 && (
        <ul className="qxf-migration-fixtures">
          {report.fixtures.map(({ id, name, from, to, channels, address: span, offsets }) => (
            <li key={id}>
              <strong>{name}</strong>
              <div>{to === from ? from : position(from, to ?? t.awaitingMode)}</div>
              <dl className="qxf-migration-metrics">
                <div><dt>{t.channels}</dt><dd>{channels.after === undefined || channels.after === channels.before ? channels.before : position(channels.before, channels.after)}</dd></div>
                <div><dt>{t.addresses}</dt><dd>{address(span.universe, span.from, span.lastBefore)}
                  {span.lastAfter !== undefined && span.lastAfter !== span.lastBefore && ` → ${address(span.universe, span.from, span.lastAfter)}`}</dd></div>
              </dl>
              {offsets.length > 0 && (
                <details className="qxf-migration-detail">
                  <summary>{t.offsets} ({offsets.length})</summary>
                  <ul>
                    {offsets.map((channel) => (
                      <li key={channel.offset}>{channel.name && `${channel.name} · `}
                        <span className={channel.kind === "lost" ? "warn" : undefined}>
                          {position(channel.offset + 1, channel.kind === "moved" ? channel.to + 1 : undefined)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
      {shows.length > 0 && (
        <div className="qxf-migration-impacts">
          <h5>{t.liveShows}</h5>
          {shows.map(({ id, name, carried, emptied }) => (
            <details key={id} className="qxf-migration-detail">
              <summary>{name} ({carried.length})</summary>
              <MigrationReferences rows={carried} fixtures={fixtures} />
              {!!emptied.length && <ul>{emptied.map((row) => <li key={row.id} className="warn">{t.emptiedFader.replace("{name}", () => row.name)}</li>)}</ul>}
            </details>
          ))}
        </div>
      )}
      {(report.canvases.length > 0 || report.cellsWithoutRender.length > 0) && (
        <details className="qxf-migration-detail">
          <summary>{t.venueCanvases}</summary>
          <MigrationReferences rows={report.canvases} fixtures={fixtures} />
          {!!report.cellsWithoutRender.length && <ul>{report.cellsWithoutRender.map(({ canvas, name, cells }) => (
            <li key={canvas} className="warn">{name} · {t.emptyCells} {cells.map((cell) => cell + 1).join(", ")}</li>
          ))}</ul>}
        </details>
      )}
      {[
        { label: t.overlaps, messages: report.overlaps.map(({ message }) => message) },
        { label: t.beyond, messages: beyond.map(({ message }) => message) },
        { label: t.aliases, messages: report.aliasModes.map(({ manufacturer, model, mode, target }) => `${manufacturer} ${model} · ${position(mode, target)}`) },
        { label: t.irreversiblePatches, messages: report.irreversiblePatches.map(({ fixture, from, to }) => `${fixtures.get(fixture) ?? fixture} · ${position(from, to)}`) },
        { label: t.unavailableShows, messages: report.unreadable.map(({ id, reason }) => `${id} · ${reason}`) },
      ].map(({ label, messages }) => messages.length > 0 && (
        <div key={label} className="qxf-migration-impacts">
          <h5>{label}</h5>
          <ul>{messages.map((message, index) => <li key={index}>{message}</li>)}</ul>
        </div>
      ))}
      {report.irreversibleMoves.length > 0 && (
        <details className="qxf-migration-detail">
          <summary>{t.irreversibleMoves}</summary>
          <MigrationReferences rows={report.irreversibleMoves} fixtures={fixtures} />
        </details>
      )}
      {canConfirm && report.requiresLossConfirmation && (
        <label className="qxf-migration-confirm">
          <input type="checkbox" checked={options.confirmLosses ?? false} disabled={disabled} onChange={(event) => onChange({ ...options, confirmLosses: event.currentTarget.checked })} />
          <span>{t.acceptLosses}</span>
        </label>
      )}
      {canConfirm && report.requiresForce && (
        <label className="qxf-migration-confirm">
          <input type="checkbox" checked={options.force ?? false} disabled={disabled} onChange={(event) => onChange({ ...options, force: event.currentTarget.checked })} />
          <span>{t.acceptOverlap}</span>
        </label>
      )}
      {report.requiresShared && (
        <div className="qxf-migration-impacts">
          <h5>{t.sharedShows}</h5>
          <ul>{sharedShows.map(({ id, name }) => <li key={id}>{name}</li>)}</ul>
          {canConfirm && (
            <label className="qxf-migration-confirm">
              <input type="checkbox" checked={options.confirmShared ?? false} disabled={disabled} onChange={(event) => onChange({ ...options, confirmShared: event.currentTarget.checked })} />
              <span>{t.acceptShared}</span>
            </label>
          )}
        </div>
      )}
    </section>
  );
}

function MigrationReferences({ rows, fixtures }: { rows: readonly FixtureCarried[]; fixtures: ReadonlyMap<string, string> }): ReactElement | null {
  const t = useT().definitionMigration;
  const place = (row: FixtureCarried, index: number) => row.kind === "canvas"
    ? index < 0 ? t.wholeFixture : t.headNumber.replace("{n}", String(index + 1)) : String(index + 1);
  if (!rows.length) return null;
  return (
    <ul>
      {rows.map((row, index) => {
        const from = place(row, row.from);
        const move = row.to === undefined ? t.loss.replace("{from}", () => from)
          : t.move.replace("{from}", () => from).replace("{to}", () => place(row, row.to!));
        return (
          <li key={`${row.kind}-${row.id}-${row.fixture}-${row.from}-${index}`}>
            <strong>{row.name}</strong> · {t.showKind[row.kind]} · {fixtures.get(row.fixture) ?? row.fixture}
            {row.channel && ` · ${row.channel}`} · <span className={row.fate === "lost" ? "qxf-migration-position warn" : "qxf-migration-position"}>{move}</span>
          </li>
        );
      })}
    </ul>
  );
}

import { useEffect, useState, type ReactElement } from "react";
import { api, can, keysUsableHere, registerKey, serverInfo, shareLink, type KeyRow, type Role, type UserRow } from "../api";
import { useT } from "../i18n-context";
import { roleLabel } from "../i18n";
import { CopyButton } from "./Copy";
import { QrCode } from "./QrCode";
import { quoted } from "../typography";
import { PasskeyTable } from "./PasskeyTable";
import { SecretInput, SecretKindSelect } from "./SecretInput";
import { PIN_RE, type SecretKind } from "../../../src/core/input-limits.js";
import { askConfirm } from "./AskConfirm";

interface RoleRow {
  id: string;
  name: string;
  rights: string[];
}

/**
 * Users (administrator): each has a role (its rights), a PIN or a password, and/or hardware keys (YubiKey, passkeys).
 * Everyone signed in as a user manages their own keys here. Share links sign a user in with their PIN, PIN accounts only.
 */
export function UsersPanel({ role }: { role: Role }): ReactElement {
  const t = useT();
  const admin = can(role, "auth:admin");
  const [users, setUsers] = useState<UserRow[]>([]);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [keys, setKeys] = useState<KeyRow[]>([]);
  /** What is typed in each user's row, and the kind chosen there (the account's own until changed). */
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [kinds, setKinds] = useState<Record<string, SecretKind>>({});
  /** The secret held now, asked on one's own row only. */
  const [current, setCurrent] = useState("");
  const [draft, setDraft] = useState<{ name: string; role: string; kind: SecretKind; secret: string }>({ name: "", role: "benevole", kind: "pin", secret: "" });
  const [share, setShare] = useState({ user: "", pin: "" });
  /** The QR code shows on request: it carries the PIN, like the link. */
  const [showQr, setShowQr] = useState(false);
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const keysHere = keysUsableHere();

  const load = () => {
    if (admin) {
      void api<UserRow[]>("/api/auth/users").then(setUsers, (e: Error) => setError(e.message));
      void api<RoleRow[]>("/api/auth/roles").then(setRoles, () => undefined);
    }
    void api<KeyRow[]>("/api/auth/passkeys").then(setKeys, () => setKeys([]));
  };
  useEffect(() => {
    load();
    void serverInfo().then((s) => setPublicUrl(s.publicUrl), () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const act = (p: Promise<unknown>, done = "") =>
    void p.then(
      () => {
        setError("");
        setMessage(done);
        load();
      },
      (e: Error) => setError(e.name === "NotAllowedError" ? t.keyCancelled : e.message),
    );
  const nameOf = (id: string) => users.find((u) => u.id === id)?.name ?? (id === role.user?.id ? role.name : id);
  const addKey = (user: string | undefined, name: string) => act(registerKey(user, name), t.keyAdded);
  const patch = (id: string, body: unknown) => act(api(`/api/auth/users/${id}`, "PATCH", body));

  const secretCell = (u: UserRow) => {
    const own: SecretKind | undefined = u.hasPassword ? "password" : u.hasPin ? "pin" : undefined;
    const kind = kinds[u.id] ?? own ?? "pin";
    const value = typed[u.id] ?? "";
    const clear = () => setTyped((all) => ({ ...all, [u.id]: "" }));
    const held = u.id === role.user?.id ? own : undefined;
    const proof = held ? { current } : {};
    const done = () => {
      clear();
      if (held) setCurrent("");
    };
    const currentLabel = held === "password" ? t.currentPassword : t.currentPin;
    const field = `${kind === "pin" ? "PIN" : t.passwordWord} ${u.name}`;
    const save = `${kind === "pin" ? t.savePin : t.savePassword} ${u.name}`;
    const remove = own === "password" ? t.removePassword : t.removePin;
    return (
      <div className="row">
        <span className="hint">{own === "pin" ? "PIN ✔" : own === "password" ? `${t.passwordWord} ✔` : t.noPin}</span>
        {held && <SecretInput key={`current-${held}`} kind={held} use="current" placeholder={currentLabel} aria-label={`${currentLabel} ${u.name}`} value={current} onValue={setCurrent} />}
        <SecretKindSelect label={`${t.secretKind} ${u.name}`} value={kind} onValue={(next) => { setKinds({ ...kinds, [u.id]: next }); clear(); }} />
        <SecretInput kind={kind} use="new" placeholder={kind === "pin" ? "PIN" : t.passwordWord} aria-label={field} value={value} onValue={(next) => setTyped({ ...typed, [u.id]: next })} />
        <button disabled={!value} aria-label={save} title={kind === "pin" ? t.savePin : t.savePassword} onClick={() => act(api(`/api/auth/users/${u.id}/${kind}`, "PUT", { [kind]: value, ...proof }).then(done), kind === "pin" ? t.pinSaved : t.passwordSaved)}>
          ✔
        </button>
        {own && (
          <button className="ghost" title={remove} aria-label={`${remove} ${u.name}`} onClick={() => act(api(`/api/auth/users/${u.id}/${own}`, "PUT", { [own]: "", ...proof }).then(done))}>
            ✕
          </button>
        )}
      </div>
    );
  };

  const withPin = users.filter((u) => u.hasPin && !u.disabled);
  const shareUser = share.user || withPin[0]?.id || "";
  const base = publicUrl ?? location.origin;
  // only what reads as a PIN goes into a link: never a password typed here by mistake
  const link = shareUser && PIN_RE.test(share.pin) ? shareLink(base, shareUser, share.pin) : "";
  const localOnly = !publicUrl && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);

  return (
    <div className="users">
      {message && <p className="hint">✔ {message}</p>}
      {error && (
        <p className="error" onClick={() => setError("")}>
          {error}
        </p>
      )}
      {admin && (
        <>
          <h2>{t.users}</h2>
          <table className="users-table">
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.disabled ? "disabled" : undefined}>
                  <td>
                    <strong>{u.name}</strong>
                    <br />
                    <small className="hint">{u.id}</small>
                  </td>
                  <td>
                    <select aria-label={`${t.role} ${u.name}`} value={u.role} onChange={(e) => patch(u.id, { role: e.target.value })}>
                      {roles.map((r) => (
                        <option key={r.id} value={r.id}>
                          {roleLabel(t, r.id, r.name)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {secretCell(u)}
                  </td>
                  <td>
                    <div className="row">
                      <span className="hint">
                        {u.keys} {t.keysCount}
                      </span>
                      {keysHere && <button onClick={() => addKey(u.id, `${t.keyOf} ${u.name}`)}>{t.addKey}</button>}
                    </div>
                  </td>
                  <td>
                    {u.id === role.user?.id ? (
                      <span className="hint">{t.thatsYou}</span>
                    ) : (
                      <div className="row">
                        <label className="inline">
                          <input type="checkbox" checked={!u.disabled} onChange={(e) => patch(u.id, { disabled: !e.target.checked })} /> {t.enabled}
                        </label>
                        <button className="ghost" onClick={() => void askConfirm(t, `${t.deleteUserConfirm} ${quoted(t, u.name)}`, { danger: true, yes: t.delete }).then((yes) => yes && act(api(`/api/auth/users/${u.id}`, "DELETE"), t.deleted))}>
                          {t.delete}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row new-user">
            <input aria-label={t.userName} placeholder={t.userName} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <select aria-label={t.role} value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })}>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {roleLabel(t, r.id, r.name)}
                </option>
              ))}
            </select>
            <SecretKindSelect label={t.secretKind} value={draft.kind} onValue={(kind) => setDraft({ ...draft, kind, secret: "" })} />
            <SecretInput kind={draft.kind} use="new" aria-label={draft.kind === "pin" ? t.pinOptional : t.passwordOptional} placeholder={draft.kind === "pin" ? t.pinOptional : t.passwordOptional} value={draft.secret} onValue={(secret) => setDraft({ ...draft, secret })} />
            <button
              className="primary"
              disabled={!draft.name.trim()}
              onClick={() => act(api("/api/auth/users", "POST", { name: draft.name.trim(), role: draft.role, [draft.kind]: draft.secret || undefined }).then(() => setDraft({ ...draft, name: "", secret: "" })), t.userAdded)}
            >
              {t.addUser}
            </button>
          </div>
          <p className="hint">{t.usersHelp}</p>
        </>
      )}

      <h2>{t.securityKeys}</h2>
      <p className="hint">{keysHere ? t.keysHelp : t.keysUnavailable}</p>
      {!admin && role.user && keysHere && <button onClick={() => addKey(undefined, `${t.keyOf} ${role.name}`)}>{t.addMyKey}</button>}
      {keys.length === 0 && <p className="hint">{t.noKeys}</p>}
      <PasskeyTable keys={keys} ownerOf={nameOf} onRemoved={(deleted) => act(deleted)} />

      {admin && withPin.length > 0 && (
        <div className="share-link">
          <h2>{t.shareTitle}</h2>
          <p className="hint">{t.shareHelp}</p>
          <div className="row">
            <select aria-label={t.user} value={shareUser} onChange={(e) => setShare({ ...share, user: e.target.value })}>
              {withPin.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
            <SecretInput kind="pin" use="new" placeholder="PIN" aria-label={t.sharePin} value={share.pin} onValue={(pin) => setShare({ ...share, pin })} />
          </div>
          {link && (
            <>
              <p className="row">
                <code className="link">{link}</code> <CopyButton text={link} />
                <button className="ghost" aria-pressed={showQr} onClick={() => setShowQr(!showQr)}>
                  {showQr ? t.hideQr : t.showQr}
                </button>
              </p>
              {showQr && (
                <div className="qr-box">
                  <QrCode text={link} label={t.qrLabel} />
                  <p className="hint">{t.qrHelp}</p>
                </div>
              )}
            </>
          )}
          {localOnly && <p className="warn">{t.shareLocal}</p>}
        </div>
      )}
    </div>
  );
}

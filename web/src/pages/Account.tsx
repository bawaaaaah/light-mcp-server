import { useEffect, useRef, useState, type ReactElement } from "react";
import { api, can, keysUsableHere, me as signedIn, registerKey, serverInfo, type KeyRow, type Role, type UserRow } from "../api";
import { useT } from "../i18n-context";
import { roleLabel } from "../i18n";
import { PasskeyTable } from "../components/PasskeyTable";
import { SecretInput, SecretKindSelect } from "../components/SecretInput";
import { isPassword, PIN_RE, type SecretKind } from "../../../src/core/input-limits.js";

/**
 * Who is signed in, their security keys (YubiKey, passkeys) and their PIN or password. Signed in with the master
 * token there is no account to hang a key on: the page offers to create one (administrator role).
 */
export function AccountPage({ role }: { role: Role }): ReactElement {
  const t = useT();
  const me = role.user;
  const admin = can(role, "auth:admin");
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [created, setCreated] = useState<UserRow | null>(null);
  const [draft, setDraft] = useState<{ name: string; kind: SecretKind; secret: string }>({ name: "", kind: "pin", secret: "" });
  /** What the account signs in with, and the kind being set (the same until changed). */
  const [own, setOwn] = useState(me?.secret);
  const [chosen, setKind] = useState<SecretKind>();
  const kind = chosen ?? own ?? "pin";
  const [secret, setSecret] = useState("");
  /** The secret the account holds now, asked to change or remove it. */
  const [current, setCurrent] = useState("");
  const [secretError, setSecretError] = useState("");
  const secretField = useRef<HTMLInputElement>(null);
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const keysHere = keysUsableHere();
  const owner = me?.id ?? created?.id;

  const load = () => void api<KeyRow[]>("/api/auth/passkeys").then((all) => setKeys(all.filter((k) => k.userId === owner)), () => setKeys([]));
  useEffect(load, [owner]);
  // an administrator may have set or removed the secret since the sign-in
  useEffect(() => {
    if (me) void signedIn().then((now) => now?.user && setOwn(now.user.secret), () => undefined);
  }, [me?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    void serverInfo().then((s) => setPublicUrl(s.publicUrl), () => undefined);
  }, []);
  const act = (p: Promise<unknown>, done: string) =>
    void p.then(
      () => {
        setError("");
        setMessage(done);
        load();
      },
      (e: Error) => setError(e.name === "NotAllowedError" ? t.keyCancelled : e.message),
    );
  const addKey = () => act(registerKey(me ? undefined : owner, `${t.keyOf} ${me?.name ?? created?.name ?? ""}`), t.keyAdded);
  const elsewhere = publicUrl && location.origin !== publicUrl ? publicUrl : null;
  const saveSecret = () => {
    if (!(kind === "pin" ? PIN_RE.test(secret) : isPassword(secret))) {
      setSecretError(kind === "pin" ? t.pinFormatError : t.passwordFormatError);
      secretField.current?.focus();
      return;
    }
    act(
      api(`/api/auth/me/${kind}`, "PUT", { [kind]: secret, current: own ? current : undefined }).then(() => {
        setSecret("");
        setCurrent("");
        setKind(kind);
        setOwn(kind);
      }),
      kind === "pin" ? t.pinSaved : t.passwordSaved,
    );
  };

  return (
    <div className="account">
      <section>
        <h2>{t.account}</h2>
        <p className="who">
          <strong>{role.user ? role.name : roleLabel(t, role.id, role.name)}</strong>
          {role.role && role.role !== role.name && <span className="hint"> · {roleLabel(t, role.id, role.role)}</span>}
        </p>
        {!me && <p className="hint">{t.signedInWithToken}</p>}
        {message && <p className="hint">✔ {message}</p>}
        {error && (
          <p className="error" onClick={() => setError("")}>
            {error}
          </p>
        )}
      </section>

      {!me && admin && !created && (
        <section className="card">
          <h2>{t.createMyAccount}</h2>
          <p className="hint">{t.createMyAccountHelp}</p>
          <div className="row">
            <input aria-label={t.userName} placeholder={t.userName} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <SecretKindSelect label={t.secretKind} value={draft.kind} onValue={(next) => setDraft({ ...draft, kind: next, secret: "" })} />
            <SecretInput kind={draft.kind} use="new" aria-label={draft.kind === "pin" ? t.pinOptional : t.passwordOptional} placeholder={draft.kind === "pin" ? t.pinOptional : t.passwordOptional} value={draft.secret} onValue={(next) => setDraft({ ...draft, secret: next })} />
            <button
              className="primary"
              disabled={!draft.name.trim()}
              onClick={() =>
                void api<UserRow>("/api/auth/users", "POST", { name: draft.name.trim(), role: "admin", [draft.kind]: draft.secret || undefined }).then(
                  (u) => {
                    setCreated(u);
                    setMessage(t.userAdded);
                  },
                  (e: Error) => setError(e.message),
                )
              }
            >
              {t.createAccount}
            </button>
          </div>
        </section>
      )}

      {owner && (
        <section className="card">
          <h2>{t.securityKeys}</h2>
          <p className="hint">{keysHere ? t.keysHelp : t.keysUnavailable}</p>
          {!keysHere && elsewhere && (
            <p>
              <a href={elsewhere}>{elsewhere}</a>
            </p>
          )}
          {keysHere && (
            <button className="primary" onClick={addKey}>
              {t.addKey}
            </button>
          )}
          {keys.length === 0 ? <p className="hint">{t.noKeys}</p> : <PasskeyTable keys={keys} onRemoved={(deleted) => act(deleted, t.deleted)} />}
        </section>
      )}

      {me && (
        <section className="card">
          <h2>{t.mySecret}</h2>
          <p className="hint">{kind === "pin" ? t.myPinHelp : t.myPasswordHelp}</p>
          {own && own !== kind && <p className="warn">{kind === "pin" ? t.pinReplacesPassword : t.passwordReplacesPin}</p>}
          <div className="row">
            {own && <SecretInput key={`current-${own}`} kind={own} use="current" aria-label={own === "pin" ? t.currentPin : t.currentPassword} placeholder={own === "pin" ? t.currentPin : t.currentPassword} value={current} onValue={setCurrent} />}
            <SecretKindSelect label={t.secretKind} value={kind} onValue={(next) => { setKind(next); setSecret(""); setSecretError(""); }} />
            <SecretInput key={kind} kind={kind} use="new" ref={secretField} aria-label={kind === "pin" ? t.newPin : t.newPassword} aria-invalid={secretError ? true : undefined} aria-describedby={secretError ? "account-secret-error" : undefined} placeholder={kind === "pin" ? t.newPin : t.newPassword} value={secret} onValue={(next) => { setSecret(next); setSecretError(""); }} />
            <button disabled={!secret} onClick={saveSecret}>
              {t.save}
            </button>
          </div>
          {secretError && <p id="account-secret-error" className="error" role="alert">{secretError}</p>}
        </section>
      )}
    </div>
  );
}

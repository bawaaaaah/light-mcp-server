import type { ComponentProps, ReactElement } from "react";
import { SECRET_KINDS, type SecretKind } from "../../../src/core/input-limits.js";
import { useT } from "../i18n-context";

/**
 * The field a PIN or a password is typed in. A PIN is hidden like a password but brings up the digit keyboard of a
 * tablet or a phone (`inputmode`, and `pattern` for older iOS), and keeps digits only. `use`: signing in with one's own
 * (a password manager may fill it) or setting a new one (it must not).
 */
export function SecretInput({ kind, use, value, onValue, ...input }: { kind: SecretKind; use: "current" | "new"; value: string; onValue: (value: string) => void } & Omit<ComponentProps<"input">, "type" | "value" | "onChange">): ReactElement {
  const pin = kind === "pin";
  return (
    <input
      {...input}
      type="password"
      inputMode={pin ? "numeric" : undefined}
      pattern={pin ? "[0-9]*" : undefined}
      autoComplete={use === "current" ? "current-password" : pin ? "off" : "new-password"}
      value={value}
      onChange={(e) => onValue(pin ? e.target.value.replace(/\D/g, "") : e.target.value)}
    />
  );
}

/** PIN or password: an account holds one of the two. */
export function SecretKindSelect({ value, onValue, label }: { value: SecretKind; onValue: (kind: SecretKind) => void; label: string }): ReactElement {
  const t = useT();
  return (
    <select aria-label={label} value={value} onChange={(e) => onValue(e.target.value as SecretKind)}>
      {SECRET_KINDS.map((kind) => (
        <option key={kind} value={kind}>
          {kind === "pin" ? "PIN" : t.passwordWord}
        </option>
      ))}
    </select>
  );
}

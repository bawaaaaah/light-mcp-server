import { useEffect } from "react";
import { control } from "../ws";
import { useT } from "../i18n-context";
import { launchNotes, type LookLaunch } from "../launch-messages";
import { showLockToast } from "./MotionLockButton";

/**
 * A hand-over (T59) is no one's command: the sub-looks it had to leave out are said here, on every screen, in the app's
 * one toast.
 */
export function HandOverNotices(): null {
  const t = useT();
  useEffect(
    () =>
      control.subscribe("light:command", (data) => {
        const event = data as { name?: string; skipped?: NonNullable<LookLaunch["subLooks"]>["skipped"] };
        if (event.name === "look.handover" && event.skipped?.length) showLockToast(launchNotes({ subLooks: { skipped: event.skipped } }, t.subLooks).join(" · "));
      }),
    [t],
  );
  return null;
}

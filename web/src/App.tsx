import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode, type ReactElement } from "react";
import { ApiError, can, SIGN_IN_LINK, keysUsableHere, lightState, login, loginUsers, loginWithKey, loginWithToken, logout, onSignedOut, rememberOnDevice, remembered, restoreSession, setApiLang, switchInProgress, unreachable, type Role } from "./api";
import { initialLang, roleLabel, TEXTS, type Lang, type Texts } from "./i18n";
import { control, stream } from "./ws";
import { useTopic } from "./hooks/useTopic";
import { DashboardsPage } from "./pages/Dashboards";
import { newerBuild } from "./freshness";
import { ReservedPage } from "./components/ReservedPage";
import { LockToastHost, MotionLockButton } from "./components/MotionLockButton";
import { I18n } from "./i18n-context";
import { closeTopDialog } from "./hooks/useDialogBehaviour";
import { useDrawer, useNarrow } from "./nav-drawer";
import { directAccount, PAGES } from "./nav";
import { NavGroups, SessionFoot } from "./components/AppNav";
import { PageTitle } from "./components/PageTitle";
import { StatusBadges, type StatusEntry } from "./components/StatusBadges";
import { Me, Nav, ShowGeneration, ShowSession, type Page } from "./app-context";
// The Live loads first (a tablet on stage needs nothing else); every other page comes on demand.
const ConsolePage = lazy(() => import("./pages/Console").then((m) => ({ default: m.ConsolePage })));
const MidiPage = lazy(() => import("./pages/Midi").then((m) => ({ default: m.MidiPage })));
const ImportPage = lazy(() => import("./pages/Import").then((m) => ({ default: m.ImportPage })));
const SongsPage = lazy(() => import("./pages/Songs").then((m) => ({ default: m.SongsPage })));
const ShowPage = lazy(() => import("./pages/Show").then((m) => ({ default: m.ShowPage })));
const OscPage = lazy(() => import("./pages/Osc").then((m) => ({ default: m.OscPage })));
const VenuePage = lazy(() => import("./pages/Venue").then((m) => ({ default: m.VenuePage })));
const LibraryPage = lazy(() => import("./pages/Library").then((m) => ({ default: m.LibraryPage })));
const NotesPage = lazy(() => import("./pages/Notes").then((m) => ({ default: m.NotesPage })));
const SettingsPage = lazy(() => import("./pages/Settings").then((m) => ({ default: m.SettingsPage })));
const ConnectPage = lazy(() => import("./pages/Connect").then((m) => ({ default: m.ConnectPage })));
const FilesPage = lazy(() => import("./pages/Files").then((m) => ({ default: m.FilesPage })));
const AccountPage = lazy(() => import("./pages/Account").then((m) => ({ default: m.AccountPage })));

/**
 * Keeps --chrome-top on the document: how much of the window's top the chrome kept there covers
 * (the header; on a tablet, the strip of pages), for a page's own sticky bar to sit just below it.
 * Nothing in full screen, where both are hidden.
 */
function keepChromeTop(app: HTMLDivElement | null): (() => void) | undefined {
  if (!app || typeof ResizeObserver === "undefined") return;
  const root = document.documentElement;
  const main = app.querySelector("main");
  const chrome = [...app.querySelectorAll<HTMLElement>(".sidebar, header.top")];
  const measure = () => {
    const m = main?.getBoundingClientRect();
    let top = 0;
    for (const el of chrome) {
      const r = el.getBoundingClientRect();
      // the side bar beside the pages (a computer) covers none of their top
      if (m && r.height && getComputedStyle(el).position === "sticky" && r.right > m.left && r.left < m.right) top += r.height;
    }
    root.style.setProperty("--chrome-top", `${top}px`);
  };
  const watch = new ResizeObserver(measure);
  for (const el of chrome) watch.observe(el);
  window.addEventListener("resize", measure);
  measure();
  return () => {
    watch.disconnect();
    window.removeEventListener("resize", measure);
    root.style.removeProperty("--chrome-top");
  };
}

/**
 * The right a page needs: the one its commands ask for, so a role only sees what it can use
 * (a volunteer gets Live and their account; the server refuses the rest anyway).
 */
const PAGE_RIGHTS: Partial<Record<Page, string>> = {
  live: "dashboards:view",
  songs: "show:write",
  show: "show:write",
  // read-only for the volunteer and read accounts: every write inside asks show:write (decision 2026-11-24)
  venue: "dashboards:view",
  library: "dashboards:view",
  console: "commands:dmx",
  midi: "midi:configure",
  osc: "show:write",
  import: "show:write",
  files: "show:write",
  notes: "show:write",
  connect: "mcp:use",
  settings: "show:write",
};

type LightState = Awaited<ReturnType<typeof lightState>>;

/** A refused PIN reads as such; anything else (too many tries) keeps the server's words. */
const pinError = (e: unknown, t: Texts) => (e instanceof ApiError && e.status !== 401 ? e.message : t.badPin);

/**
 * A finger, not a mouse: the on-screen keyboard would open on an autofocused field and cover the form. The primary pointer
 * (`pointer`, not `any-pointer`): a laptop with a touch screen is used with its keyboard and keeps the autofocus, while
 * the 44 px targets elsewhere follow `any-pointer` (a touch screen is there to be pressed whatever the main pointer).
 */
const touchScreen = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;

/** The master token first (default), a hardware key where it works, then a PIN for a user picked below. */
function Login({ onLogin, t, initialError = "" }: { onLogin: (r: Role) => void; t: Texts; initialError?: string }) {
  const [token, setToken] = useState("");
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  const [keys, setKeys] = useState(false);
  const [user, setUser] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState(initialError);
  const [stay, setStay] = useState(remembered());
  useEffect(() => rememberOnDevice(stay), [stay]);
  useEffect(() => {
    void loginUsers()
      .then((r) => {
        setUsers(r.users);
        setKeys(r.keys && keysUsableHere());
        setUser(r.users[0]?.id ?? "");
      })
      .catch(() => setUsers([]));
  }, []);
  const signInWithKey = () =>
    void loginWithKey().then(onLogin, (err: Error) => setError(err.name === "NotAllowedError" ? t.keyCancelled : err.message));
  const submitToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const role = await loginWithToken(token.trim());
    if (role) onLogin(role);
    else {
      setError(t.badToken);
      setToken("");
    }
  };
  const submitPin = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      onLogin(await login(pin, user || undefined));
    } catch (err) {
      setError(pinError(err, t));
      setPin("");
    }
  };
  return (
    <div className="login">
      <h1>{t.appName}</h1>
      <form className="token-login" onSubmit={(e) => void submitToken(e)}>
        <input autoFocus={!touchScreen()} type="password" autoComplete="off" placeholder={t.token} value={token} onChange={(e) => setToken(e.target.value)} />
        <button type="submit" disabled={!token.trim()}>
          {t.login}
        </button>
      </form>
      {keys && (
        <button type="button" className="key-login" onClick={signInWithKey}>
          {t.loginWithKey}
        </button>
      )}
      <h2>{t.orPin}</h2>
      {users.length === 0 ? (
        <p className="hint">{t.noPins}</p>
      ) : (
        <form className="pin-login" onSubmit={(e) => void submitPin(e)}>
          <select aria-label={t.user} value={user} onChange={(e) => setUser(e.target.value)}>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
          <input inputMode="numeric" type="password" placeholder={t.pin} value={pin} onChange={(e) => setPin(e.target.value)} />
          <button type="submit" disabled={!pin}>
            {t.login}
          </button>
        </form>
      )}
      <label className="inline stay" title={t.staySignedInHelp}>
        <input type="checkbox" checked={stay} onChange={(e) => setStay(e.target.checked)} /> {t.staySignedIn}
      </label>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/**
 * A page that cannot load (its file missing even after a reload, an error while drawing it) says so
 * in its place, with « Reload »: the navigation and the other pages stay usable, and the next page
 * opened starts afresh (the guard is keyed by page).
 */
class PageGuard extends Component<{ children: ReactNode; failed: string; reload: string }, { error?: string }> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  render() {
    if (this.state.error === undefined) return this.props.children;
    return (
      <div className="page-failed" role="alert">
        <p className="error">
          {this.props.failed} <small className="hint">({this.state.error})</small>
        </p>
        <button className="primary" onClick={() => location.reload()}>
          {this.props.reload}
        </button>
      </div>
    );
  }
}

export function App(): ReactElement | null {
  const [lang, setLang] = useState<Lang>(initialLang());
  const [role, setRole] = useState<Role | null>(null);
  const [checked, setChecked] = useState(false);
  const [unreachableServer, setUnreachableServer] = useState(false);
  const [linkError, setLinkError] = useState("");
  const [up, setUp] = useState(false);
  // The link down for more than a moment (server restarting, network): said plainly, buttons are dead.
  const [lost, setLost] = useState(false);
  // A newer interface on the server (an update since this tab opened): offered, never forced on a
  // page someone may be editing in. Checked when the link comes back, when the tab is shown again,
  // and every ten minutes.
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (!up) return;
    const check = () => void newerBuild().then((newer) => newer && setStale(true));
    check();
    const onShow = () => document.visibilityState === "visible" && check();
    document.addEventListener("visibilitychange", onShow);
    const timer = window.setInterval(check, 10 * 60_000);
    return () => {
      document.removeEventListener("visibilitychange", onShow);
      window.clearInterval(timer);
    };
  }, [up]);
  useEffect(() => {
    if (up || !role) return setLost(false);
    const timer = window.setTimeout(() => setLost(true), 3000);
    return () => window.clearTimeout(timer);
  }, [up, role]);
  useEffect(
    () =>
      onSignedOut(() => {
        setRole(null);
        setLinkError(TEXTS[lang].sessionEnded);
      }),
    [lang],
  );
  const live = useTopic<LightState | null>("light:state", null);
  const sourceName = (ip: string) => (output?.foreignLocal?.includes(ip) ? `${ip} (${t.thisMachine})` : ip);
  // The topic only speaks on a change: read the current state once signed in.
  const [seed, setSeed] = useState<LightState | null>(null);
  const output = live ?? seed;
  const openShow = useRef<string | undefined>(undefined);
  const [page, setPage] = useState<Page>(() => (PAGES.includes(location.hash.slice(1) as Page) ? (location.hash.slice(1) as Page) : "live"));
  const t = TEXTS[lang];
  const narrow = useNarrow();
  const drawer = useDrawer(narrow);
  // a session lost behind an open drawer (a refused call, a revoked token) must not leave the page locked or the drawer waiting for the next sign-in
  const { reset: resetDrawer } = drawer;
  useEffect(() => {
    if (!role) resetDrawer();
  }, [role, resetDrawer]);

  useEffect(() => {
    let stop = false;
    let timer: number | undefined;
    // the server restarting (or the network) is no reason to sign out: say so and try again
    const attempt = () =>
      void restoreSession().then(
        (r) => {
          if (stop) return;
          setUnreachableServer(false);
          setRole(r);
          setChecked(true);
        },
        (err: unknown) => {
          if (stop) return;
          if (unreachable(err)) {
            setUnreachableServer(true);
            timer = window.setTimeout(attempt, 2000);
            return;
          }
          setLinkError(pinError(err, TEXTS[lang]));
          setChecked(true);
        },
      );
    attempt();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the session is restored once, when the app opens; `lang` is only read to word a failure, and a language change must not restart the restore
  }, []);
  useEffect(() => {
    if (role) void lightState().then(setSeed, () => undefined);
  }, [role]);
  useEffect(() => {
    if (!role) return;
    const off = control.onStatus(setUp);
    void control.connect();
    void stream.connect();
    return () => {
      off();
      control.close();
      stream.close();
    };
  }, [role]);
  const pageRef = useRef(page);
  pageRef.current = page;
  useEffect(() => {
    if (location.hash.slice(1) === page) return;
    // an address with no page (the first visit, or a stray one) is given its page in place: a new entry would make the first back do nothing
    if (PAGES.includes(location.hash.slice(1) as Page)) location.hash = page;
    else history.replaceState(null, "", `#${page}`);
  }, [page]);
  // The back button, a swipe or an address typed in this tab only change the hash.
  useEffect(() => {
    const follow = () => {
      // a sign-in link pasted into this tab: api.ts reloads the page to read it, and it must reach the reload as it is
      if (SIGN_IN_LINK.test(location.hash)) return;
      const next = location.hash.slice(1) as Page;
      if (next === pageRef.current) return;
      // a window is open (an editor, the drawer): back closes it the way its own buttons would (asking before a draft is lost),
      // and the address goes back to the page that stays
      if (closeTopDialog()) {
        history.pushState(null, "", `#${pageRef.current}`);
        return;
      }
      // a page the role may not open is shown reserved, as at a reload; an address that names no page is put right
      if (PAGES.includes(next)) setPage(next);
      else history.replaceState(null, "", `#${pageRef.current}`);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  // Another show opened (here or on another screen): every page reloads its data.
  useEffect(() => {
    const id = output?.show?.id;
    if (!id) return;
    // the page that switched shows itself reloads once it has kept what it needs (switchingShow)
    if (openShow.current && openShow.current !== id && !switchInProgress()) location.reload();
    openShow.current = id;
  }, [output?.show?.id]);

  const switchLang = (l: Lang) => {
    setLang(l);
    setApiLang(l);
    try {
      localStorage.setItem("lang", l);
    } catch {
      /* ignore */
    }
  };

  if (!checked) return unreachableServer ? <p className="unreachable" role="alert">{t.serverUnreachable}</p> : null;
  if (!role) return <Login t={t} onLogin={setRole} initialError={linkError} />;
  const allowed = (p: Page) => !PAGE_RIGHTS[p] || can(role, PAGE_RIGHTS[p]) || (p === "settings" && can(role, "auth:admin"));
  const pages = PAGES.filter(allowed);
  const home: Page = pages[0] ?? "account";
  // a page the role has no right to says so, with the way back (never a silent redirect)
  // the default landing page (Live) a role cannot open falls back to its first page; any other is said reserved
  const reserved = !allowed(page) && page !== "live";
  const shown: Page | null = allowed(page) ? page : reserved ? null : home;
  const direct = directAccount(pages);
  // the states the header reports, as data: words on a computer, one compact badge on a narrow screen
  const states: StatusEntry[] = [];
  if (output?.standby) {
    states.push({ key: "standby", className: "badge standby", icon: "⏸", text: `⏸ ${t.standbyShort}`, label: t.standbyShort, title: `${t.standby}${output.foreignSources?.length ? ` · ${t.otherHolds} ${output.foreignSources.map(sourceName).join(", ")}` : ""}. ${t.standbyHelp}` });
  } else if (output?.foreignSources?.length) {
    const others = output.foreignSources.map(sourceName).join(", ");
    states.push({ key: "other", className: "badge conflict", icon: "⚠", text: `⚠ ${t.otherSource}${t.colon} ${others}`, label: `${t.otherSource}${t.colon} ${others}`, title: t.otherSourceHelp });
  }
  if (output?.liveAi) states.push({ key: "ai", className: "badge standby", icon: "✦", text: `✦ ${t.liveAi}`, label: t.liveAi, title: t.liveAiHelp, onClick: () => allowed("show") && setPage("show") });
  if (output?.parked) states.push({ key: "parked", className: "badge conflict", icon: "🔧", count: output.parked, text: `🔧 ${output.parked} ${t.parkedChannels}`, label: `${output.parked} ${t.parkedChannels}`, title: t.parkedHelp, onClick: () => allowed("console") && setPage("console") });
  if (output?.program) states.push({ key: "program", className: "badge standby", icon: "♪", text: `${t.programLabel}${t.colon} ${output.program}`, label: `${t.programLabel}${t.colon} ${output.program}`, title: t.programActiveHelp });
  const go = (p: Page) => {
    drawer.close();
    setPage(p);
  };
  const signOut = () => {
    drawer.close();
    void logout().then(() => setRole(null));
  };
  return (
    <I18n.Provider value={t}>
      <Nav.Provider value={(p) => allowed(p) && setPage(p)}>
      <Me.Provider value={role}>
      <ShowGeneration.Provider value={output?.showGeneration}>
      <ShowSession.Provider value={output?.showSession}>
      <div className={["app", narrow && "narrow", drawer.open && "drawer-open", drawer.animate && "drawer-anim", narrow && shown !== "live" && "with-live-fab"].filter(Boolean).join(" ")} ref={keepChromeTop}>
      {/* below 1000 px this is the drawer; above, the side bar */}
      <aside
        className="sidebar"
        ref={drawer.panel}
        id="nav-drawer"
        {...(drawer.open ? { role: "dialog", "aria-modal": true, "aria-label": t.navigation } : {})}
        inert={narrow && !drawer.open}
        // what its own controls did not take stays here: the Live's digit keys must not change dashboard behind it
        onKeyDown={drawer.open ? (e) => e.stopPropagation() : undefined}
        {...drawer.swipe}
      >
        <div className="brand">
          {t.appName}
          {narrow && (
            <button className="ghost drawer-close" aria-label={t.closeMenu} onClick={drawer.close}>
              ✕
            </button>
          )}
        </div>
        <div className="drawer-body">
          <NavGroups pages={pages} shown={shown ?? page} onPick={go} t={t} />
          {narrow && <SessionFoot role={role} lang={lang} onLang={switchLang} onLogout={signOut} t={t} />}
        </div>
      </aside>
      {narrow && <div className="drawer-backdrop" aria-hidden="true" onClick={drawer.close} />}
      <div className="main-col" inert={drawer.open}>
      {lost && (
        <div className="link-lost" role="alert">
          ⚠ {t.linkLost}
        </div>
      )}
      {stale && !lost && (
        <div className="new-version" role="status">
          {t.newVersion} <button onClick={() => location.reload()}>{t.reload}</button>
        </div>
      )}
      <header className="top">
        {narrow &&
          (direct ? (
            <button className={shown === "account" ? "ghost menu-button account-direct active" : "ghost menu-button account-direct"} aria-current={shown === "account" ? "page" : undefined} onClick={() => go("account")}>
              {t.accountShort}
            </button>
          ) : (
            <button ref={drawer.opener} className="ghost menu-button" aria-label={t.openMenu} aria-haspopup="dialog" aria-controls="nav-drawer" aria-expanded={drawer.open} onClick={drawer.toggle}>
              ☰
            </button>
          ))}
        {/* on the Live the « ◉ Live » button already says it, and the show's name keeps the room */}
        {narrow && shown !== "live" && <PageTitle text={t[shown ?? page] as string} />}
        <div className="status">
          {output?.show && (
            <button className="badge show-name" title={t.openShow} onClick={() => allowed("files") && setPage("files")}>
              {output.show.name}
            </button>
          )}
          {/* « Figer les lyres » (T26): on every page, only where the venue has moving heads */}
          <MotionLockButton variant="bar" />
          {/* the lock controls' messages, one at a time, wherever the control is (a portal at the bottom of the window) */}
          <LockToastHost />

          <StatusBadges narrow={narrow} entries={states} />
        </div>
        <div className="right">
          <span className={up ? "dot ok" : "dot ko"} title={up ? t.connected : t.disconnected} />
          {/* on the Live this says where we are (the title is hidden); on the other pages the fixed « ◉ Live » at the bottom takes the room back */}
          {narrow && shown === "live" && allowed("live") && (
            <button className="live-button active" aria-label={t.live} aria-current="page" onClick={() => go("live")}>
              ◉ {t.live}
            </button>
          )}
          {!narrow && (
            <>
              <button className="role ghost" title={`${roleLabel(t, role.id, role.role ?? role.name)} · ${t.account}`} onClick={() => setPage("account")}>
                {/* a user named after a built-in role (the French label, as created by default) reads in the interface's language */}
                {roleLabel(t, role.id, role.name)}
              </button>
              <select aria-label={t.language} value={lang} onChange={(e) => switchLang(e.target.value as Lang)}>
                <option value="fr">FR</option>
                <option value="en">EN</option>
              </select>
              <button className="ghost" onClick={signOut}>
                {t.logout}
              </button>
            </>
          )}
        </div>
      </header>
      <main>
        <PageGuard key={shown ?? "reserved"} failed={t.pageFailed} reload={t.reload}>
        <Suspense fallback={<p className="hint page-loading" role="status">{t.loading}</p>}>
        {reserved && <ReservedPage role={roleLabel(t, role.id, role.name)} backLabel={t[home] as string} onBack={() => setPage(home)} />}
        {shown === "live" && <DashboardsPage role={role} gamepadGeneration={output?.showGeneration} gamepadShow={output?.show?.id} />}
        {shown === "songs" && <SongsPage />}
        {shown === "show" && <ShowPage />}
        {shown === "venue" && <VenuePage />}
        {shown === "library" && <LibraryPage />}
        {shown === "console" && <ConsolePage />}
        {shown === "midi" && <MidiPage showSession={output?.midiShowSession} />}
        {shown === "osc" && <OscPage />}
        {shown === "import" && <ImportPage />}
        {shown === "notes" && <NotesPage />}
        {shown === "files" && <FilesPage role={role} />}
        {shown === "connect" && <ConnectPage role={role} />}
        {shown === "settings" && <SettingsPage role={role} />}
        {shown === "account" && <AccountPage role={role} />}
        {shown === "account" && narrow && direct && <SessionFoot role={role} lang={lang} onLang={switchLang} onLogout={signOut} t={t} />}
        </Suspense>
        </PageGuard>
      </main>
      {/* back to the Live under the thumb, from every other page; none on the Live, so that nothing sits over the playing area */}
      {narrow && shown !== "live" && allowed("live") && (
        <button className="live-fab" aria-label={t.backToLive} onClick={() => go("live")}>
          ◉ {t.live}
        </button>
      )}
      </div>
      </div>
      </ShowSession.Provider>
      </ShowGeneration.Provider>
      </Me.Provider>
      </Nav.Provider>
    </I18n.Provider>
  );
}

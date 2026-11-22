import { createContext, useContext } from "react";
import type { Role } from "./api";

export type Page = "live" | "songs" | "show" | "venue" | "library" | "console" | "midi" | "osc" | "import" | "notes" | "files" | "connect" | "settings" | "account";

/** Opens another page from inside one (the getting-started guide, links between pages). */
export const Nav = createContext<(page: Page) => void>(() => undefined);
export const useNav = (): ((page: Page) => void) => useContext(Nav);
/** Who is signed in (role and rights), for a component that offers more to some. */
export const Me = createContext<Role | null>(null);
export const useMe = (): Role | null => useContext(Me);

/** Identity of the active show session for requests prepared on an earlier screen. */
export const ShowGeneration = createContext<string | undefined>(undefined);
export const useShowGeneration = (): string | undefined => useContext(ShowGeneration);

/** Stable during edits. Changes when the server reloads the active show or venue. */
export const ShowSession = createContext<string | undefined>(undefined);
export const useShowSession = (): string | undefined => useContext(ShowSession);

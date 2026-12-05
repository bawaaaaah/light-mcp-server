/** The virtual port of the DJ's numbered commands, encoded as CCs. */
export const OS2L_PORT = "OS2L";

/** Learned ports can be exact. Legacy filters still accept substrings, regardless of case. */
export function matchesMidiPort(input: { port?: string; exactPort?: boolean }, port?: string): boolean {
  if (port === OS2L_PORT && input.port?.toLowerCase() !== OS2L_PORT.toLowerCase()) return false;
  if (!input.port) return true;
  if (input.exactPort) return port === input.port;
  return !port || port.toLowerCase().includes(input.port.toLowerCase());
}

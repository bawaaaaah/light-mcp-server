/**
 * Limits the server enforces and the interface checks beside the field, so the two never disagree.
 * Pure: imported by the web as by the server.
 */

/** A PIN: 4 to 8 digits. */
export const PIN_RE = /^\d{4,8}$/;

/** The highest Art-Net port address (15 bits: net, sub-net, universe). */
export const MAX_ARTNET_PORT_ADDRESS = 32767;

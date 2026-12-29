import { z } from "zod";
import { OscLevelSchema, OscPeerSchema } from "../osc/access.js";
import type { LightConfig, ConfigSection } from "../light-config.js";
import type { CommandRegistry } from "./registry.js";

/** Who may do what over OSC: read and set from the OSC page, never over OSC itself. */
export function registerOscCommands(reg: CommandRegistry, config: ConfigSection<"osc">, apply: (next: LightConfig["osc"]) => void): void {
  const access = () => ({ level: config.get().level, peers: config.get().peers });
  reg.register({
    name: "osc.access.get",
    title: "Droits OSC",
    titleEn: "OSC rights",
    description: "What OSC senders may do: `level` for everybody (none, play, edit, all) and `peers`, exceptions by IPv4 address or range (address/bits), the narrowest one winning.",
    right: "auth:admin",
    readOnly: true,
    origins: ["ui", "cli"],
    profiles: ["setup"],
    schema: z.object({}),
    run: access,
  });
  reg.register({
    name: "osc.access.set",
    title: "Régler les droits OSC",
    titleEn: "Set OSC rights",
    hints: "I",
    changes: ["machine"],
    description: "Sets what OSC senders may do, at once. play: looks, levels, tempo, blackout, Panic, positions; edit: also the show's content and the output's setup; all: also shows and venues (delete, reset). OSC has no password and a UDP address can be forged: this guards against mistakes, not against a hostile machine.",
    right: "auth:admin",
    origins: ["ui", "cli"],
    profiles: ["setup"],
    schema: z.object({ level: OscLevelSchema, peers: z.array(OscPeerSchema).max(64) }),
    run: async (next) => {
      config.put({ ...config.get(), ...next });
      apply(config.get());
      await config.save();
      return access();
    },
  });
}

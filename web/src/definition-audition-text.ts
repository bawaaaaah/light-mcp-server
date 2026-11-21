export const auditionFr = {
  title: "Simulation DMX", intro: "Calcul en lecture seule à partir du brouillon, sans envoi DMX.",
  mode: "Mode DMX", slot: "Canal du mode", range: "Plage DMX", full: "Canal entier · 0–255",
  input: "Valeur à simuler", midpoint: "Milieu de la plage", valid: (min: number, max: number): string => `Saisissez un entier de ${min} à ${max}, ou laissez le champ vide pour utiliser le milieu.`,
  empty: "Affectez un canal à un mode dans le brouillon pour le simuler.", run: "Simuler", pending: "Calcul en cours…",
  findFixtures: "Simulez ce canal pour rechercher les appareils correspondants dans le patch.",
  fixture: "Appareil à comparer", relative: "Brouillon seul", noMatch: "Aucun appareil du patch ne correspond à ce canal du brouillon.",
  readRight: "La comparaison avec la sortie d’un appareil nécessite le droit dashboards:view.",
  result: "Résultat de la simulation", offset: "Décalage depuis l’adresse de départ", bounds: "Bornes DMX",
  requested: "Valeur demandée", address: "Adresse dans le patch", addressOf: (universe: number, address: number): string => `Univers ${universe} · adresse ${address}`,
  staticValue: "Valeur après règles statiques", observed: "Dernière sortie observée", unknown: "Aucune trame connue",
  parked: "Valeur forcée en console", blackout: "Blackout actif", clamps: "Corrections des règles", limits: "Le calcul applique les règles statiques du patch. Le forçage, le blackout, les durées et les mouvements relèvent de la sortie en direct.",
};

export const auditionEn: typeof auditionFr = {
  title: "DMX simulation", intro: "Read-only calculation from the draft, with no DMX transmission.",
  mode: "DMX mode", slot: "Mode channel", range: "DMX range", full: "Whole channel · 0–255",
  input: "Value to simulate", midpoint: "Range midpoint", valid: (min, max) => `Enter an integer from ${min} to ${max}, or leave the field empty to use the midpoint.`,
  empty: "Assign a channel to a mode in the draft to simulate it.", run: "Simulate", pending: "Calculating…",
  findFixtures: "Simulate this channel to find matching fixtures in the patch.",
  fixture: "Fixture to compare", relative: "Draft only", noMatch: "No patched fixture matches this draft channel.",
  readRight: "Comparing a fixture’s output requires the dashboards:view permission.",
  result: "Simulation result", offset: "Offset from the start address", bounds: "DMX bounds",
  requested: "Requested value", address: "Patched address", addressOf: (universe, address) => `Universe ${universe} · address ${address}`,
  staticValue: "Value after static rules", observed: "Last observed output", unknown: "No frame observed",
  parked: "Console park value", blackout: "Blackout active", clamps: "Rule adjustments", limits: "The calculation applies the patch’s static rules. Console parks, blackout, timing and movement apply to the live output.",
};

// How the label of a range of a colour channel is read: a pure, token-based reading (no substring search on the raw label).
// The label is split in tokens; what names a function is a TOKEN (a whole word, by its root), never a piece of a word.

/** A token of a label: a word (a digit glued to it stays in it: « strobe1 », « r1 »), a number, a percent sign, an arrow, a dash, a slash, a bracket. Any other punctuation (« _ », « . », « , »…) only separates words. */
export type Token =
  | { kind: "word"; text: string }
  | { kind: "number"; text: string }
  | { kind: "percent" | "arrow" | "dash" | "slash" | "open" | "close" };

const TOKEN = /(\d+(?:[.,]\d+)?)|(s2l|[a-z]+\d*)|(%)|(->|=>|→|⇒)|([-–—])|(\/)|(\()|(\))/g;

/** The label as tokens: lowercase, accents stripped, decimals with a point or a comma kept whole. */
export function tokenise(label: string): Token[] {
  const text = label.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    if (m[1] !== undefined) out.push({ kind: "number", text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: "word", text: m[2] });
    else if (m[3] !== undefined) out.push({ kind: "percent" });
    else if (m[4] !== undefined) out.push({ kind: "arrow" });
    else if (m[5] !== undefined) out.push({ kind: "dash" });
    else if (m[6] !== undefined) out.push({ kind: "slash" });
    else if (m[7] !== undefined) out.push({ kind: "open" });
    else out.push({ kind: "close" });
  }
  return out;
}

/** The words that name a function, whole (with their inflections) or by a root that opens the word (« strobing », « soundactive »). */
const FUNCTION_WORD = new RegExp(
  "^(?:" +
    [
      // roots that open the word
      "strob\\w*", "sound\\w*", "music\\w*", "program\\w*", "macro\\w*", "chas\\w*", "jump\\w*", "random\\w*", "alternat\\w*", "rotat\\w*", "sequenc\\w*",
      "crossfad\\w*", "rainbow\\w*", "effect\\w*", "blink\\w*", "gradient\\w*", "puls\\w*", "cycl\\w*", "chang\\w*", "twinkl\\w*", "flicker\\w*", "breath\\w*",
      "shak\\w*", "sweep\\w*", "persec\\w*",
      // whole words, with their inflections only
      "auto", "automatic", "autorun", "automode", "spin(?:s|ning|ner|ners)?", "scan(?:s|ned|ning|ner|ners)?", "flash(?:es|ed|ing)?", "shows?", "prog", "prg", "builtin", "scenes?", "presets?",
      "fx", "transitions?", "blinders?", "beats?", "s2l", "microphones?", "mics?", "resets?", "resetting", "fad(?:e|es|ed|ing)", "waves?", "waved", "runs?", "running",
      "runner", "patterns?", "audio", "rates?", "speeds?", "hz", "fps",
    ].join("|") +
    ")$",
);
/** Words that start with a root above and name nothing (a whole-word list: the roots that open a word would catch them). */
const NOT_A_FUNCTION = new Set(["fader", "faders", "showroom", "autumn", "spindle", "wavelength", "prefade", "scenery", "soundproof", "changeover"]);

/** An index glued to a word does not change it (« Scene12 », « Strobe1 »). */
const isFunctionWord = (word: string): boolean => {
  const bare = word.replace(/\d+$/, "");
  return FUNCTION_WORD.test(bare) && !NOT_A_FUNCTION.has(bare);
};

/** The full negations a colour channel may carry, built from the QLC+ library (the labels that name a function only to say it is off): their words, in order. */
const SAFE_WORDS = new Set([
  "no strobe", "no strobing", "no strobe effect", "no function", "no effect", "no effects", "no macro", "no macros", "no program", "no sound", "no auto", "no automatic",
  "no reset", "not reset", "without reset", "no fade", "no pattern", "no pulse", "no flash", "no rotation", "no spin", "no strobe at any level", "no strobe at any speed",
  "strobe off", "strobe open", "strobe closed", "strobe disabled", "strobe stop", "strobe inactive", "strobe led off", "strobe effect off",
  "sound off", "sound control off", "macro off", "effect off", "spin stop", "rotation stop", "reset off", "tilt reset off", "pan reset off", "reset p t fade off",
]);

/** Does the label name a function (a word of a function, or a frequency « per sec », « 1/s »)? */
export function namesFunction(tokens: readonly Token[]): boolean {
  return tokens.some((t, i) => {
    if (t.kind !== "word") return false;
    if (isFunctionWord(t.text)) return true;
    const next = tokens[i + 1];
    // « built in », « built-in », « per sec(ond) », « 10 / s » (a number then « / s » is read at the slash)
    if (t.text === "built") {
      const after = next?.kind === "dash" ? tokens[i + 2] : next;
      return after?.kind === "word" && after.text === "in";
    }
    if (t.text === "per") return next?.kind === "word" && /^(?:sec\w*|s)$/.test(next.text);
    return false;
  }) || tokens.some((t, i) => t.kind === "slash" && tokens[i - 1]?.kind === "number" && tokens[i + 1]?.kind === "word" && (tokens[i + 1] as { text: string }).text === "s");
}

/**
 * Is the label WHOLE one of the short full negations (« No strobe », « Strobe off »), alone or ramping to a level (« No strobe to 10,5% »)?
 * The words are compared exactly. What follows them is nothing, an index (« No strobe 2 »), or exactly « to <number> % » (and an index):
 * any other number, an arrow, a dash before a number, a destination makes the label no negation, which is the safe side (a function).
 * Brackets, slashes and punctuation separate words and are not read, a dash between words neither.
 */
export function isFullNegation(tokens: readonly Token[]): boolean {
  const kept: Token[] = [];
  for (const [i, t] of tokens.entries()) {
    if (t.kind === "arrow") return false;
    if (t.kind === "dash") {
      if (tokens[i + 1]?.kind === "number") return false;
      continue;
    }
    if (t.kind === "slash" || t.kind === "open" || t.kind === "close") continue;
    kept.push(t);
  }
  let n = 0;
  while (kept[n]?.kind === "word") n++;
  const words = kept.slice(0, n).map((t) => (t as { text: string }).text);
  const rest = kept.slice(n);
  const ramp = words.at(-1) === "to";
  if (ramp) words.pop();
  const kinds = rest.map((t) => t.kind).join(" ");
  const tailOk = ramp ? kinds === "number percent" || kinds === "number percent number" : kinds === "" || kinds === "number";
  return tailOk && SAFE_WORDS.has(words.join(" "));
}

/** A label names a function, and no full negation excuses it. */
export const labelNamesFunction = (label: string): boolean => {
  const tokens = tokenise(label);
  return namesFunction(tokens) && !isFullNegation(tokens);
};

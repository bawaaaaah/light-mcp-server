// How the label of a range of a colour channel is read: a pure, token-based reading (no substring search on the raw label).
// The label is split in tokens; functions are named by whole tokens or token sequences.

/**
 * A token of a label. The tokenisation drops no character: every non-blank character belongs to a token.
 * word: letters from any script (trailing digits stay in the word: « strobe1 », « r1 »); number; percent; arrow; dash; slash; brackets;
 * sep: ASCII punctuation (« _ », « . », « , »…), which only separates words; other: remaining non-blank characters.
 */
export type Token =
  | { kind: "word"; text: string }
  | { kind: "number"; text: string }
  | { kind: "percent" | "arrow" | "dash" | "slash" | "open" | "close" | "sep" | "other" };

// Order matters: « s2l » only as a whole token, an arrow before a dash (« -> »), the specific signs before the catch-alls.
const TOKEN = new RegExp(
  [
    "(?<number>\\d+(?:[.,]\\d+)?)",
    "(?<s2l>s2l(?![\\p{L}\\d]))",
    "(?<word>\\p{L}+\\d*)",
    "(?<percent>%)",
    "(?<arrow>->|=>|[\\u2190-\\u21ff\\u2794-\\u27bf\\u27f0-\\u27ff\\u2900-\\u297f\\u2b00-\\u2bff])",
    "(?<dash>\\p{Pd}|\\u2212)",
    "(?<slash>\\/)",
    "(?<open>\\()",
    "(?<close>\\))",
    "(?<sep>[!-/:-@\\[-`{-~])",
    "(?<other>\\S)",
  ].join("|"),
  "gu",
);

/** The label as tokens: NFKC (full-width forms and « ㎐ » become plain), accents stripped, lowercase; decimals with a point or a comma kept whole. */
export function tokenise(label: string): Token[] {
  const text = label.normalize("NFKC").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const g = m.groups!;
    if (g.number !== undefined) out.push({ kind: "number", text: g.number });
    else if (g.s2l !== undefined) out.push({ kind: "word", text: "s2l" });
    else if (g.word !== undefined) out.push({ kind: "word", text: g.word });
    else {
      const kind = (["percent", "arrow", "dash", "slash", "open", "close", "sep"] as const).find((k) => g[k] !== undefined);
      out.push({ kind: kind ?? "other" });
    }
  }
  return out;
}

/** The words that name a function, whole (with their inflections) or by a root that opens the word (« strobing », « soundactive »). */
const FUNCTION_WORD = new RegExp(
  "^(?:" +
    [
      // roots that open the word
      "strob\\w*", "sound\\w*", "music\\w*", "program\\w*", "macro\\w*", "chas\\w*", "jump\\w*", "random\\w*", "alternat\\w*", "rotat\\w*", "sequenc\\w*",
      "crossfad\\w*", "rainbow\\w*", "effect\\w*", "blink\\w*", "gradient\\w*", "puls\\w*", "cycl(?:e|es|ed|ing|ic|ical)", "chang\\w*", "twinkl\\w*", "flicker\\w*", "breath\\w*",
      "shak\\w*", "sweep\\w*", "persec\\w*",
      // whole words, with their inflections only
      "auto", "autorun", "automode", "spin(?:s|ning|ner|ners)?", "scan(?:s|ned|ning|ner|ners)?", "flash(?:es|ed|ing)?", "shows?", "prog", "prg", "builtin", "scenes?", "presets?",
      "fx", "transitions?", "blinders?", "beats?", "s2l", "microphones?", "mics?", "resets?", "resetting", "fad(?:e|es|ed|ing)", "waves?", "waved", "runs?", "running",
      "runner", "patterns?", "audio", "rates?", "speeds?", "hz", "fps",
      // a function by its word (« No function » stays a full negation below), a frequency, a tempo, a self test
      "frequenc(?:y|ies)", "bpm", "tempo", "automat(?:ic|ically|ion)", "flashers?", "demos?", "demonstrations?", "multifunctions?", "selftest",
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
  // the counterparts, so that the list is symmetric
  "program off", "pattern off", "spin off", "function off", "no change", "no preset", "no presets",
  "no scene", "no sequence", "no chase", "without effect", "without effects", "without strobe", "without function", "without macro", "without program", "without sound",
]);

/** Does the label name a function by a word, a phrase, a frequency or a speed ramp? */
export function namesFunction(all: readonly Token[]): boolean {
  const tokens = all.filter((t) => t.kind !== "sep");
  const word = (t: Token | undefined): string | undefined => (t?.kind === "word" ? t.text : undefined);
  return tokens.some((t, i) => {
    if (t.kind === "slash") return tokens[i - 1]?.kind === "number" && word(tokens[i + 1]) === "s"; // « 10 / s »
    if (t.kind !== "word") return false;
    if (isFunctionWord(t.text)) return true;
    // « function » names one unless it is negated (« No function », « Without function ») ; « Function 2 », « Special function », « Functions » do
    if (/^functions?$/.test(t.text)) return !/^(?:no|not|without|non)$/.test(word(tokens[i - 1]) ?? "");
    const next = tokens[i + 1];
    // « built in », « built-in », « self test »; « per » then a whole unit of time (« per sec », never « per section »)
    const second = word(next?.kind === "dash" ? tokens[i + 2] : next);
    if (t.text === "built") return second === "in";
    if (t.text === "self") return second === "test"; // « self test »
    if (t.text === "per") return /^(?:s|secs?|seconds?)$/.test(word(next) ?? "");
    if (word(next) === "time" && /^(?:step|fade|run|running|hold|chase)$/.test(t.text)) return true;
    if ((t.text === "slow" || t.text === "fast") && (next?.kind === "arrow" || next?.kind === "dash" || word(next) === "to")) {
      return word(tokens[i + 2]) === (t.text === "slow" ? "fast" : "slow");
    }
    return false;
  });
}

/**
 * Is the label WHOLE one of the short full negations (« No strobe », « Strobe off »), alone or ramping to a level (« No strobe to 10,5% »)?
 * The words are compared exactly. What follows them is nothing, an integer index (« No strobe 2 »), or exactly « to <number> % » (and an index):
 * any other number, an arrow, a dash before a number (through brackets too), a symbol or a word of another script, a destination makes
 * the label no negation, which is the safe side (a function). Brackets, slashes and ASCII punctuation separate words, a dash between words too.
 */
export function isFullNegation(all: readonly Token[]): boolean {
  const tokens = all.filter((t) => t.kind !== "sep");
  const kept: Token[] = [];
  for (const [i, t] of tokens.entries()) {
    if (t.kind === "arrow") return false;
    if (t.kind === "dash") {
      // the destination, through brackets: « No strobe - (10) »
      const after = tokens.slice(i + 1).find((x) => x.kind !== "open" && x.kind !== "close");
      if (after?.kind === "number") return false;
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
  const integer = (t: Token | undefined): boolean => t?.kind === "number" && /^\d+$/.test(t.text);
  const tailOk = ramp
    ? rest[0]?.kind === "number" && rest[1]?.kind === "percent" && (rest.length === 2 || (rest.length === 3 && integer(rest[2])))
    : rest.length === 0 || (rest.length === 1 && integer(rest[0]));
  return tailOk && SAFE_WORDS.has(words.join(" "));
}

/** A label names a function, and no full negation excuses it. */
export const labelNamesFunction = (label: string): boolean => {
  const tokens = tokenise(label);
  return namesFunction(tokens) && !isFullNegation(tokens);
};

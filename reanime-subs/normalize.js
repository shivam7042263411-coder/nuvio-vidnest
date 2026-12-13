/**
 * Fixed subtitle geometry and look for the Reanime addon.
 *
 * Every release bakes its own PlayRes, font, size and per-line \pos into its
 * .ass file, so the same episode can render at a different height, size and
 * typeface on every stream. normalizeAss() rewrites dialogue styling to one
 * fixed look, expressed as a fraction of PlayResY so it is resolution
 * independent.
 *
 * Position copies the source releases (SubsPlease-style): bottom-anchored
 * ~60px at 1080p. Size is nudged up for TV viewing: ~80px at 1080p.
 *
 * Signs / OP / ED / on-screen text are left untouched: they are pinned to
 * picture elements and must not be dragged to the dialogue line.
 *
 * The dialogue face is embedded by font.js, so the look does not depend on
 * which fonts the player's device happens to have.
 */

export const GEOMETRY = {
  fontRatio: 80 / 1080,
  marginRatio: 60 / 1080
};

// Dubtitles read the dub script against a sub stream, so they sit lower
// (closer to the bottom edge) and run a little larger than native dialogue
// tracks. Smaller MarginV pushes the text down toward the bottom of the frame;
// the larger font shrinks the wrap budget in wrapDubDialogue() to match.
export const DUB_GEOMETRY = {
  fontRatio: 90 / 1080,
  marginRatio: 20 / 1080
};

// Dialogue look applied to every stream; `null` keeps what the release shipped.
// These are the metrics the releases themselves use (Gandhi Sans, white, thick
// black outline, no shadow, bottom-centred) rather than a player default, so an
// episode looks like the release it came from. The bold face is the one the
// source ships and embeds, hence Bold -1.
export const DIALOGUE_STYLE = {
  Fontname: "Gandhi Sans",
  Bold: "-1",
  Italic: "0",
  PrimaryColour: "&H00FFFFFF",
  OutlineColour: "&H00000000",
  BackColour: "&H80000000",
  BorderStyle: "1",
  Outline: "4",
  Shadow: "0",
  Spacing: "0",
  // Full-width bottom-centred dialogue: no left/right padding, vertical
  // margin set separately to marginPx. Per-line event margins are also
  // overridden below so a release can't push dialogue off-grid.
  MarginL: "0",
  MarginR: "0"
};

// Sign / OP / ED / on-screen-text styles are left alone: they are pinned to
// picture elements and must not be dragged to the dialogue line. Style names
// are written by hand, so they arrive glued together ("UUSigns") or misspelled
// ("Tittle"); split camelCase and tolerate one typo before matching.
const SIGN_TOKENS = new Set([
  "sign", "signs", "op", "ed", "opening", "ending", "title", "note", "screen",
  "text", "typeset", "fx", "karaoke", "song", "songs", "lyric", "lyrics",
  "credit", "credits", "insert", "caption", "disclaimer"
]);

// Only long names are worth a typo check: "op"/"ed"/"fx" are too short to
// compare fuzzily without catching unrelated styles.
const LONG_SIGN_TOKENS = [...SIGN_TOKENS].filter((token) => token.length >= 5);

function styleTokens(name) {
  return String(name || "")
    // "UUSigns Only 0" -> "UU Signs Only 0"
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function withinOneEdit(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (a.length < b.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export function isDialogueStyle(name) {
  return !styleTokens(name).some(
    (token) =>
      SIGN_TOKENS.has(token) ||
      (token.length >= 5 && LONG_SIGN_TOKENS.some((sign) => withinOneEdit(token, sign)))
  );
}

// Default field order for an ASS v4+ style row. Only used when the section has
// no Format line; otherwise the file's own Format decides the column order.
const STYLE_DEFAULT_INDEX = {
  fontname: 1,
  fontsize: 2,
  primarycolour: 3,
  outlinecolour: 5,
  backcolour: 6,
  bold: 7,
  italic: 8,
  spacing: 13,
  borderstyle: 15,
  outline: 16,
  shadow: 17,
  alignment: 18,
  marginv: 21
};

function fieldsOf(line, prefix) {
  return line.slice(prefix.length).trim().split(",");
}

function styleIndex(format, name) {
  if (!format) {
    const i = STYLE_DEFAULT_INDEX[name.toLowerCase()];
    return i === undefined ? -1 : i;
  }
  return format.findIndex((f) => f.trim().toLowerCase() === name.toLowerCase());
}

// Remove tags that pin, resize or restyle a dialogue line, so the fixed style
// actually wins. Font family, colours and border/shadow vary per release and
// are dropped; emphasis (\b / \i), karaoke timing and fades are preserved.
function stripGeometry(text) {
  return String(text).replace(/\{([^}]*)\}/g, (_, inner) => {
    const out = inner
      .replace(/\\iclip\([^)]*\)/g, "")
      .replace(/\\i?clip\([^)]*\)/g, "")
      .replace(/\\pos\([^)]*\)/g, "")
      .replace(/\\move\([^)]*\)/g, "")
      .replace(/\\org\([^)]*\)/g, "")
      .replace(/\\an\d+/g, "")
      .replace(/\\a\d+/g, "")
      .replace(/\\fn[^\\}]*/g, "")
      .replace(/\\[1-4]?c&H[0-9a-f]+&?/gi, "")
      .replace(/\\[1-4]?a&H[0-9a-f]+&?/gi, "")
      .replace(/\\bord[\d.]+/g, "")
      .replace(/\\shad[\d.]+/g, "")
      .replace(/\\blur[\d.]+/g, "")
      .replace(/\\be\d+/g, "")
      .replace(/\\fscx\d+(?:\.\d+)?/g, "")
      .replace(/\\fscy\d+(?:\.\d+)?/g, "")
      .replace(/\\fs\d+(?:\.\d+)?/g, "")
      .replace(/\\fsp\d+(?:\.\d+)?/g, "")
      .replace(/\\q\d+/g, "")
      .replace(/\\p\d+/g, "");
    return out.trim() ? "{" + out + "}" : "";
  });
}

export function normalizeAss(text, geometry = GEOMETRY) {
  if (!text) return text;
  const resY = Number((/^PlayResY:\s*(\d+)/mi.exec(text) || [])[1]) || 1080;
  const fontPx = Math.max(1, Math.round(geometry.fontRatio * resY));
  const marginPx = Math.max(0, Math.round(geometry.marginRatio * resY));

  const lines = String(text).split(/\r?\n/);
  let section = "";
  let styleFormat = null;
  let eventFormat = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(raw);
    if (header) {
      section = header[1].trim().toLowerCase();
      continue;
    }

    if (section === "v4+ styles" || section === "v4 styles") {
      if (/^Format:/i.test(raw)) {
        styleFormat = fieldsOf(raw, "Format:");
      } else if (/^Style:/i.test(raw)) {
        const fields = fieldsOf(raw, "Style:");
        if (!isDialogueStyle(fields[0])) continue;
        const apply = (name, value) => {
          if (value === null || value === undefined) return;
          const at = styleIndex(styleFormat, name);
          if (at >= 0 && at < fields.length) fields[at] = String(value);
        };
        apply("Fontsize", fontPx);
        apply("Alignment", "2");
        apply("MarginV", marginPx);
        Object.keys(DIALOGUE_STYLE).forEach((name) => apply(name, DIALOGUE_STYLE[name]));
        lines[i] = "Style: " + fields.join(",");
      }
      continue;
    }

    if (section === "events") {
      if (/^Format:/i.test(raw)) {
        eventFormat = fieldsOf(raw, "Format:");
      } else if (/^Dialogue:/i.test(raw)) {
        const fields = fieldsOf(raw, "Dialogue:");
        const format = eventFormat || ["Layer", "Start", "End", "Style", "Name", "MarginL", "MarginR", "MarginV", "Effect", "Text"];
        const styleAt = format.findIndex((f) => f.trim().toLowerCase() === "style");
        const textAt = format.findIndex((f) => f.trim().toLowerCase() === "text");
        if (styleAt < 0 || textAt < 0) continue;
        const body = fields.slice(textAt).join(",");
        // Drawings and sign styles keep their own position.
        if (!isDialogueStyle(fields[styleAt]) || /\\p[1-9]/.test(body)) continue;
        // Override per-line margins so a release can't push dialogue away from
        // the fixed position (event margins beat style margins in libass).
        const marginLAt = format.findIndex((f) => f.trim().toLowerCase() === "marginl");
        const marginRAt = format.findIndex((f) => f.trim().toLowerCase() === "marginr");
        const marginVAt = format.findIndex((f) => f.trim().toLowerCase() === "marginv");
        if (marginLAt >= 0 && marginLAt < fields.length) fields[marginLAt] = "0";
        if (marginRAt >= 0 && marginRAt < fields.length) fields[marginRAt] = "0";
        if (marginVAt >= 0 && marginVAt < fields.length) fields[marginVAt] = String(marginPx);
        lines[i] = "Dialogue: " + fields.slice(0, textAt).join(",") + "," + stripGeometry(body);
      }
      continue;
    }
  }
  return lines.join("\n");
}

// Gandhi Sans Bold averages ~0.55em per glyph; the outline eats 4px a side.
const AVG_GLYPH_EM = 0.55;
const OUTLINE_PX = 4;

// Words, but never split inside an override block ({\pos(...)} etc).
function wordsOf(text) {
  const words = [];
  let word = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "{") depth += 1;
    if (ch === "}" && depth) depth -= 1;
    if (ch === " " && depth === 0) {
      if (word) words.push(word);
      word = "";
      continue;
    }
    word += ch;
  }
  if (word) words.push(word);
  return words;
}

function balance(words, total, count) {
  const lines = [];
  let at = 0;
  let used = 0;
  for (let left = count; left > 1; left--) {
    const aim = (total - used) / left;
    let line = words[at++];
    while (at < words.length && line.length + 1 + words[at].length <= aim) {
      line += " " + words[at++];
    }
    lines.push(line);
    used += line.length + 1;
  }
  lines.push(words.slice(at).join(" "));
  return lines;
}

function wrapSegment(segment, budget) {
  if (segment.length <= budget) return [segment];
  const words = wordsOf(segment);
  if (words.length < 2) return [segment]; // nothing to break on

  // Spread the cue over the fewest lines that fit, evenly: filling the first
  // line to the edge leaves a one-word orphan on the last, which reads badly.
  // A word boundary can overflow a line, so widen the count until it all fits.
  for (let count = Math.ceil(segment.length / budget); count < words.length; count++) {
    const lines = balance(words, segment.length, count);
    if (lines.every((line) => line.length <= budget)) return lines;
  }
  return words;
}

// Dubtitles come from a .srt, so they carry no authored line breaks and a long
// cue renders as one line running off the frame. Wrap it here instead of
// trusting the player to honour WrapStyle. Native .ass tracks keep the breaks
// their release shipped, so only the dubtitle route calls this.
export function wrapDubDialogue(text, geometry = DUB_GEOMETRY) {
  if (!text) return text;
  const playW = Number((/^PlayResX:\s*(\d+)/mi.exec(text) || [])[1]) || 1920;
  const resY = Number((/^PlayResY:\s*(\d+)/mi.exec(text) || [])[1]) || 1080;
  const fontPx = Math.max(1, geometry.fontRatio * resY);
  const budget = Math.max(8, Math.floor((playW - OUTLINE_PX * 2) / (fontPx * AVG_GLYPH_EM)));

  const lines = String(text).split(/\r?\n/);
  let section = "";
  let textAt = -1;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(raw);
    if (header) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    if (section !== "events") continue;
    if (/^Format:/i.test(raw)) {
      textAt = fieldsOf(raw, "Format:").findIndex((f) => f.trim().toLowerCase() === "text");
      continue;
    }
    if (!/^Dialogue:/i.test(raw)) continue;
    const fields = fieldsOf(raw, "Dialogue:");
    const at = textAt >= 0 ? textAt : fields.length - 1;
    if (at <= 0 || at >= fields.length) continue;
    const body = fields.slice(at).join(",");
    if (!body.trim()) continue;
    const wrapped = body
      .split(/\\[Nn]/)
      .map((segment) => wrapSegment(segment.trim(), budget).join("\\N"))
      .join("\\N");
    lines[i] = "Dialogue: " + fields.slice(0, at).join(",") + "," + wrapped;
  }
  return lines.join("\n");
}
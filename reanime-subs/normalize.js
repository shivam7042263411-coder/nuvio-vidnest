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
  Spacing: "0"
};

// Sign / OP / ED / on-screen-text styles are left alone: they are pinned to
// picture elements and must not be dragged to the dialogue line. Match whole
// tokens so "ED_Eng", "OP - ENG" and "Op TL" are caught, while "Default - Alt"
// is not.
const SIGN_TOKENS = new Set([
  "sign", "signs", "op", "ed", "opening", "ending", "title", "note", "screen",
  "text", "typeset", "fx", "karaoke", "song", "songs", "lyric", "lyrics",
  "credit", "credits", "insert", "caption", "disclaimer"
]);

export function isDialogueStyle(name) {
  return !String(name || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((token) => SIGN_TOKENS.has(token));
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
        lines[i] = "Dialogue: " + fields.slice(0, textAt).join(",") + "," + stripGeometry(body);
      }
      continue;
    }
  }
  return lines.join("\n");
}
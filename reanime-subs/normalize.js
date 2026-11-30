/**
 * Fixed subtitle geometry for the Reanime addon.
 *
 * Every release bakes its own PlayRes, font size and per-line \pos into its
 * .ass file, so the same episode can render at a different height and size on
 * every stream. normalizeAss() rewrites dialogue styling to one fixed geometry,
 * expressed as a fraction of PlayResY so it is resolution independent.
 *
 * Position copies SubsPlease: bottom-anchored ~60px at 1080p.
 * Size is nudged up for TV viewing: ~80px at 1080p (SubsPlease is ~72px).
 *
 * Signs / OP / ED / on-screen text are left untouched: they are pinned to
 * picture elements and must not be dragged to the dialogue line.
 */

export const GEOMETRY = {
  fontRatio: 80 / 1080,
  marginRatio: 60 / 1080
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

// Default field order for ASS v4+ / v4 styles blocks.
const STYLE_DEFAULT_INDEX = { fontsize: 2, alignment: 18, marginv: 21 };

function fieldsOf(line, prefix) {
  return line.slice(prefix.length).trim().split(",");
}

function styleIndex(format, name) {
  if (!format) return STYLE_DEFAULT_INDEX[name.toLowerCase()];
  const i = format.findIndex((f) => f.trim().toLowerCase() === name);
  return i >= 0 ? i : STYLE_DEFAULT_INDEX[name.toLowerCase()];
}

// Remove tags that pin or resize a dialogue line. Everything else (colors,
// italics, karaoke timing, fades, blur) is preserved.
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
        const fontAt = styleIndex(styleFormat, "Fontsize");
        const alignAt = styleIndex(styleFormat, "Alignment");
        const marginAt = styleIndex(styleFormat, "MarginV");
        if (fontAt >= 0) fields[fontAt] = String(fontPx);
        if (alignAt >= 0) fields[alignAt] = "2";
        if (marginAt >= 0) fields[marginAt] = String(marginPx);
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
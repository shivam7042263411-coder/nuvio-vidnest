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
      .replace(/\\(?:pos|move|org)\([^)]*$/, "")
      .replace(/\\an\d+/g, "")
      .replace(/\\a\d+/g, "")
      .replace(/\\fn[^\\}]*/g, "")
      .replace(/\\[1-4]?c&H[0-9a-f]+&?/gi, "")
      .replace(/\\[1-4]?a&H[0-9a-f]+&?/gi, "")
      .replace(/\\[xy]bord[\d.]+/g, "")
      .replace(/\\bord[\d.]+/g, "")
      .replace(/\\[xy]shad[\d.]+/g, "")
      .replace(/\\shad[\d.]+/g, "")
      .replace(/\\pbo-?[\d.]+/g, "")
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

// ---------------------------------------------------------------------------
// Canvas canonicalisation
//
// Releases author their scripts at whatever PlayRes they like: 640x360,
// 832x360, 1920x1080. A player that honours PlayRes scales them all to the
// same picture; one that does not (drawing script units as pixels) renders a
// 360p script at a third of the fixed 80px style, pinned to the frame edge.
// Rescaling every script once to 1920x1080 makes both kinds of player render
// identical geometry.
// ---------------------------------------------------------------------------

export const CANVAS_W = 1920;
export const CANVAS_H = 1080;

const STYLE_X = new Set(["marginl", "marginr", "spacing"]);
const STYLE_Y = new Set(["fontsize", "marginv", "outline", "shadow", "be", "blur"]);
// Override tags carry the same metrics under rendered tag names rather than
// style-column names (`\fs` = Fontsize, `\bord` = Outline, `\fsp` = Spacing).
const TAG_X = new Set(["fsp", "xbord", "xshad"]);
const TAG_Y = new Set(["fs", "bord", "ybord", "shad", "yshad", "be", "blur", "pbo"]);

const STYLE_FORMAT_FALLBACK = [
  "Name", "Fontname", "Fontsize", "PrimaryColour", "SecondaryColour", "OutlineColour", "BackColour",
  "Bold", "Italic", "Underline", "StrikeOut", "ScaleX", "ScaleY", "Spacing", "Angle",
  "BorderStyle", "Outline", "Shadow", "Alignment", "MarginL", "MarginR", "MarginV", "Encoding"
];
const EVENT_FORMAT_FALLBACK = ["Layer", "Start", "End", "Style", "Name", "MarginL", "MarginR", "MarginV", "Effect", "Text"];

function fmtNum(n) {
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "";
}

function scaleNumText(v, factor) {
  const n = Number(v);
  return Number.isFinite(n) ? fmtNum(n * factor) : v;
}

function scalePair(list, sx, sy) {
  const parts = String(list || "").split(",");
  if (parts.length >= 2) {
    parts[0] = scaleNumText(parts[0], sx);
    parts[1] = scaleNumText(parts[1], sy);
  }
  return parts.join(",");
}

function scaleQuad(list, sx, sy) {
  const parts = String(list || "").split(",");
  if (parts.length >= 4) {
    parts[0] = scaleNumText(parts[0], sx);
    parts[1] = scaleNumText(parts[1], sy);
    parts[2] = scaleNumText(parts[2], sx);
    parts[3] = scaleNumText(parts[3], sy);
  }
  return parts.join(",");
}

// Drawing coordinates always arrive as alternating x y pairs (m/l take one
// pair, b/s take three), so scaling every number by its position is enough.
function scaleVector(text, sx, sy) {
  let axis = 0;
  return String(text || "").replace(/-?(?:\d+\.?\d*|\.\d+)/g, (num) => {
    const scaled = fmtNum(Number(num) * (axis === 0 ? sx : sy));
    axis ^= 1;
    return scaled;
  });
}

function scaleTagBlock(block, sx, sy, state) {
  // A malformed tag can omit the closing paren (seen in the wild:
  // `\pos(418,120}`); scale its coordinates up to the end of the block so a
  // fixed position still moves with the canvas.
  const closed = String(block).replace(/\\(pos|org|move|clip|iclip)\(([^)]*)$/, (whole, name, args) => {
    if (name === "pos" || name === "org") return "\\" + name + "(" + scalePair(args, sx, sy);
    if (name === "move") return "\\move(" + scaleQuad(args, sx, sy);
    const inner = /[a-zA-Z]/.test(args) ? scaleVector(args, sx, sy) : scaleQuad(args, sx, sy);
    return "\\" + name + "(" + inner;
  });
  return closed.replace(
    /\\([a-zA-Z]+)(?:\(([^()]*)\))?(-?\d*\.?\d+)?/g,
    (whole, name, parens, num) => {
      const tag = "\\" + name + (parens !== undefined ? "(" + parens + ")" : "") + (num !== undefined ? num : "");
      if (name === "p" && num !== undefined) {
        state.p = Number(num);
        return tag;
      }
      if ((name === "pos" || name === "org") && parens !== undefined) {
        return "\\" + name + "(" + scalePair(parens, sx, sy) + ")";
      }
      if (name === "move" && parens !== undefined) {
        return "\\move(" + scaleQuad(parens, sx, sy) + ")";
      }
      if ((name === "clip" || name === "iclip") && parens !== undefined) {
        const inner = /[a-zA-Z]/.test(parens) ? scaleVector(parens, sx, sy) : scaleQuad(parens, sx, sy);
        return "\\" + name + "(" + inner + ")";
      }
      if (name === "t" && parens !== undefined) {
        const inner = String(parens);
        const firstTag = inner.search(/\\/);
        if (firstTag >= 0) {
          return "\\t(" + inner.slice(0, firstTag) + scaleTagBlock(inner.slice(firstTag), sx, sy, state) + ")";
        }
        return tag;
      }
      if (num !== undefined) {
        const factor = TAG_X.has(name) ? sx : TAG_Y.has(name) ? sy : 0;
        if (factor) return "\\" + name + fmtNum(Number(num) * factor);
      }
      return tag;
    }
  );
}

function scaleEventText(text, sx, sy) {
  const state = { p: 0 };
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "{") {
      const end = text.indexOf("}", i + 1);
      if (end < 0) {
        out += text.slice(i);
        break;
      }
      out += "{" + scaleTagBlock(text.slice(i + 1, end), sx, sy, state) + "}";
      i = end + 1;
      continue;
    }
    let next = text.indexOf("{", i);
    if (next < 0) next = text.length;
    const chunk = text.slice(i, next);
    out += state.p > 0 ? scaleVector(chunk, sx, sy) : chunk;
    i = next;
  }
  return out;
}

export function rescaleAss(text) {
  if (!text) return text;
  const srcX = Number((/^PlayResX:\s*(\d+)/mi.exec(text) || [])[1]) || 384;
  const srcY = Number((/^PlayResY:\s*(\d+)/mi.exec(text) || [])[1]) || 288;
  const sx = CANVAS_W / srcX;
  const sy = CANVAS_H / srcY;
  if (Math.abs(sx - 1) < 1e-6 && Math.abs(sy - 1) < 1e-6) return text;

  let body = String(text);
  if (!/^PlayResX:/im.test(body)) {
    body = body.replace(/^\[Script Info\][^\n]*\n/im, (line) => line + "PlayResX: " + CANVAS_W + "\n");
  }
  if (!/^PlayResY:/im.test(body)) {
    body = body.replace(/^PlayResX:[^\n]*\n/im, (line) => line + "PlayResY: " + CANVAS_H + "\n");
  }

  const lines = body.split(/\r?\n/);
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
    if (section === "script info") {
      if (/^PlayResX:/i.test(raw)) lines[i] = "PlayResX: " + CANVAS_W;
      else if (/^PlayResY:/i.test(raw)) lines[i] = "PlayResY: " + CANVAS_H;
      continue;
    }
    if (section === "v4+ styles" || section === "v4 styles") {
      if (/^Format:/i.test(raw)) {
        styleFormat = fieldsOf(raw, "Format:");
      } else if (/^Style:/i.test(raw)) {
        const fields = fieldsOf(raw, "Style:");
        const format = styleFormat || STYLE_FORMAT_FALLBACK;
        for (let f = 0; f < format.length && f < fields.length; f++) {
          const name = format[f].trim().toLowerCase();
          const factor = STYLE_X.has(name) ? sx : STYLE_Y.has(name) ? sy : 0;
          if (!factor) continue;
          const value = Number(fields[f]);
          if (Number.isFinite(value) && value !== 0) fields[f] = fmtNum(value * factor);
        }
        lines[i] = "Style: " + fields.join(",");
      }
      continue;
    }
    if (section === "events") {
      if (/^Format:/i.test(raw)) {
        eventFormat = fieldsOf(raw, "Format:");
        continue;
      }
      const kind = /^(Dialogue|Comment):/i.exec(raw);
      if (!kind) continue;
      const prefix = kind[1].slice(0, 1).toUpperCase() + kind[1].slice(1).toLowerCase() + ":";
      const fields = fieldsOf(raw, kind[0]);
      const format = eventFormat || EVENT_FORMAT_FALLBACK;
      const textAt = format.findIndex((f) => f.trim().toLowerCase() === "text");
      if (textAt < 0 || textAt >= fields.length) continue;
      for (let f = 0; f < textAt && f < format.length; f++) {
        const name = format[f].trim().toLowerCase();
        const factor = name === "marginl" || name === "marginr" ? sx : name === "marginv" ? sy : 0;
        if (!factor) continue;
        const value = Number(fields[f]);
        if (Number.isFinite(value) && value !== 0) fields[f] = fmtNum(value * factor);
      }
      const eventText = fields.slice(textAt).join(",");
      lines[i] = prefix + " " + fields.slice(0, textAt).join(",") + "," + scaleEventText(eventText, sx, sy);
      continue;
    }
  }
  return lines.join("\n");
}
// ---------------------------------------------------------------------------
// Track merging
//
// Some releases ship signs/songs or honorific notes as a separate ASS file.
// Appending them to the full-dialogue track gives one complete file. Events
// already present in the base (same timing and text) are skipped so a "Signs &
// Songs" subset does not double-render, and a same-time alternate dialogue
// line from an Honorifics variant is dropped in favour of the base wording.
// Companion styles get a "Signs " name when their own name looks like a
// dialogue style, so normalizeAss() leaves pinned sign geometry untouched.
// ---------------------------------------------------------------------------

function assFields(raw) {
  const at = raw.indexOf(":");
  if (at < 0) return null;
  return raw.slice(at + 1).trim().split(",");
}

function convertStyleLine(raw, fromFormat, toFormat, newName) {
  const fields = assFields(raw) || [newName];
  const from = fromFormat && fromFormat.length ? fromFormat : STYLE_FORMAT_FALLBACK;
  const to = toFormat && toFormat.length ? toFormat : STYLE_FORMAT_FALLBACK;
  let out;
  if (from.join("|").toLowerCase() === to.join("|").toLowerCase()) {
    out = fields.slice();
  } else {
    const byName = new Map();
    from.forEach((name, i) => byName.set(name.trim().toLowerCase(), fields[i]));
    out = to.map((name) => {
      const value = byName.get(name.trim().toLowerCase());
      return value === undefined ? "" : value;
    });
  }
  if (!out.length) out = [newName];
  out[0] = newName;
  return ("Style: " + out.join(",")).trim();
}

function parseAssDialogue(raw, format) {
  const at = raw.indexOf(":");
  if (at < 0 || !/^Dialogue$/i.test(raw.slice(0, at).trim())) return null;
  const fields = raw.slice(at + 1).replace(/^\s+/, "").split(",");
  const fmt = format && format.length ? format : EVENT_FORMAT_FALLBACK;
  const names = fmt.map((name) => name.trim().toLowerCase());
  const styleAt = names.indexOf("style");
  const textAt = names.indexOf("text");
  const layerAt = names.indexOf("layer");
  const startAt = names.indexOf("start");
  const endAt = names.indexOf("end");
  if (styleAt < 0 || textAt < 0) return null;
  return {
    fields,
    fmt,
    styleAt,
    textAt,
    style: (fields[styleAt] || "").trim(),
    layer: layerAt >= 0 ? String(fields[layerAt] || "").trim() : "0",
    start: fields[startAt] || "",
    end: fields[endAt] || "",
    text: fields.slice(textAt).join(",")
  };
}

function rebuildAssDialogue(ev, baseFormat, style, text) {
  const fmt = baseFormat && baseFormat.length ? baseFormat : ev.fmt;
  const names = fmt.map((name) => name.trim().toLowerCase());
  const textAt = names.indexOf("text");
  if (textAt < 0) return null;
  const source = new Map();
  ev.fmt.forEach((name, i) => {
    const key = name.trim().toLowerCase();
    source.set(key, key === "text" ? text : i < ev.fields.length ? ev.fields[i] : "");
  });
  source.set("style", style);
  const before = fmt.slice(0, textAt).map((name) => {
    const value = source.get(name.trim().toLowerCase());
    return value === undefined ? "" : value;
  });
  return "Dialogue: " + before.join(",") + "," + text;
}

function escapeAssName(name) {
  return String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function uniqueStyle(base, used) {
  if (!used.has(base)) return base;
  let n = 1;
  let name;
  do {
    name = base + " " + n;
    n += 1;
  } while (used.has(name));
  return name;
}

export function mergeAss(base, supplements = []) {
  if (!base) return base;
  const baseLines = String(base).split(/\r?\n/);
  const extraStyles = [];
  const extraEvents = [];
  const styleLines = new Map();
  const eventKeys = new Set();
  const dialogueTimes = new Set();
  let baseStyleFormat = null;
  let baseEventFormat = null;
  let section = "";
  let stylesSeen = false;

  const register = (ev) => {
    eventKeys.add(ev.layer + "|" + ev.start + "|" + ev.end + "|" + ev.text);
    if (isDialogueStyle(ev.style) && !/\\p[1-9]/.test(ev.text)) {
      dialogueTimes.add(ev.start + "|" + ev.end);
    }
  };

  for (const raw of baseLines) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(raw);
    if (header) {
      section = header[1].trim().toLowerCase();
      if (section === "v4+ styles" || section === "v4 styles") stylesSeen = true;
      continue;
    }
    if (section === "v4+ styles" || section === "v4 styles") {
      if (/^Format:/i.test(raw)) {
        baseStyleFormat = assFields(raw);
      } else if (/^Style:/i.test(raw)) {
        const fields = assFields(raw) || [];
        const name = (fields[0] || "").trim();
        if (name) styleLines.set(name, convertStyleLine(raw, baseStyleFormat, baseStyleFormat, name));
      }
      continue;
    }
    if (section === "events") {
      if (/^Format:/i.test(raw)) {
        baseEventFormat = assFields(raw);
      } else if (/^Dialogue:/i.test(raw)) {
        const ev = parseAssDialogue(raw, baseEventFormat);
        if (ev) register(ev);
      }
    }
  }

  supplements.forEach((supplement, index) => {
    if (!supplement) return;
    const lines = String(supplement).split(/\r?\n/);
    const rename = new Map();
    let sec = "";
    let styleFormat = null;
    let eventFormat = null;

    for (const raw of lines) {
      const header = /^\s*\[([^\]]+)\]\s*$/.exec(raw);
      if (header) {
        sec = header[1].trim().toLowerCase();
        continue;
      }
      if (sec === "v4+ styles" || sec === "v4 styles") {
        if (/^Format:/i.test(raw)) {
          styleFormat = assFields(raw);
          continue;
        }
        if (!/^Style:/i.test(raw)) continue;
        const fields = assFields(raw) || [];
        const original = (fields[0] || "").trim();
        if (!original) continue;
        let name = original;
        if (isDialogueStyle(original)) {
          name = uniqueStyle("Signs " + original, styleLines);
        } else {
          const line = convertStyleLine(raw, styleFormat, baseStyleFormat, original);
          if (styleLines.has(original) && styleLines.get(original) !== line) {
            name = uniqueStyle(original + " M" + (index + 1), styleLines);
          }
        }
        if (name !== original) rename.set(original, name);
        if (!styleLines.has(name)) {
          const line = convertStyleLine(raw, styleFormat, baseStyleFormat, name);
          styleLines.set(name, line);
          extraStyles.push(line);
        }
        continue;
      }
      if (sec === "events") {
        if (/^Format:/i.test(raw)) {
          eventFormat = assFields(raw);
          continue;
        }
        if (!/^Dialogue:/i.test(raw)) continue;
        const ev = parseAssDialogue(raw, eventFormat);
        if (!ev) continue;
        const key = ev.layer + "|" + ev.start + "|" + ev.end + "|" + ev.text;
        if (eventKeys.has(key)) continue;
        const isDialogue = isDialogueStyle(ev.style) && !/\\p[1-9]/.test(ev.text);
        if (isDialogue && dialogueTimes.has(ev.start + "|" + ev.end)) continue;
        let style = rename.get(ev.style) || ev.style;
        let text = ev.text;
        for (const [oldName, newName] of rename) {
          if (style === oldName) style = newName;
          if (text.includes("\\r" + oldName)) {
            text = text.replace(
              new RegExp("\\\\r" + escapeAssName(oldName) + "(?=\\\\|\\})", "g"),
              "\\r" + newName
            );
          }
        }
        const line = rebuildAssDialogue(ev, baseEventFormat, style, text);
        if (!line) continue;
        extraEvents.push(line);
        eventKeys.add(key);
        if (isDialogue) dialogueTimes.add(ev.start + "|" + ev.end);
      }
    }
  });

  if (!extraStyles.length && !extraEvents.length) return base;

  const out = [];
  section = "";
  let stylesFlushed = false;
  let eventsFlushed = false;
  for (const raw of baseLines) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(raw);
    if (header) {
      if (section === "v4+ styles" || section === "v4 styles") {
        out.push(...extraStyles);
        stylesFlushed = true;
      }
      if (section === "events") {
        out.push(...extraEvents);
        eventsFlushed = true;
      }
      section = header[1].trim().toLowerCase();
    }
    out.push(raw);
  }
  if ((section === "v4+ styles" || section === "v4 styles") && !stylesFlushed) out.push(...extraStyles);
  if (section === "events" && !eventsFlushed) out.push(...extraEvents);
  if (!stylesSeen && extraStyles.length) {
    // ensureAssHeader() guarantees a style section for Reanime files; this
    // only guards hand-built callers that omitted it.
    const at = out.findIndex((line) => /^\s*\[Events\]\s*$/i.test(line));
    const block = ["[V4+ Styles]", ...extraStyles];
    if (at >= 0) out.splice(at, 0, ...block);
    else out.push(...block);
  }
  return out.join("\n");
}

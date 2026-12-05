// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Builds the Word version of docs/DATABASE.md (docs/database/my-dix_database.docx), with the
// diagrams as images. `--render` first re-renders every docs/database/<name>.mmd to <name>.png with the
// Mermaid CLI, using an installed Chrome / Edge (CHROME_PATH, default Edge). Needs the npm packages `docx`
// and, for --render, `@mermaid-js/mermaid-cli` (installed with PUPPETEER_SKIP_DOWNLOAD=1), e.g. in a
// tools folder given by NODE_PATH:
//   set NODE_PATH=<tools>\node_modules
//   node docs/database/make_docs.js --render
// Understands the Markdown DATABASE.md uses: # to #### headings, paragraphs, "- " and "1. " lists, pipe
// tables (\| inside a cell), images and inline `code`, **bold** and [links](...).

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  Document, Packer, Paragraph, TextRun, ImageRun, Table, TableRow, TableCell, WidthType, ShadingType,
  BorderStyle, HeadingLevel, AlignmentType, LevelFormat, PageOrientation, Header, Footer, PageNumber,
  TableOfContents, LineRuleType,
} = require("docx");

const DIR = __dirname;
const SRC = path.join(DIR, "..", "DATABASE.md");
const OUT = path.join(DIR, "my-dix_database.docx");
const FONT = "Arial";
const MONO = "Consolas";

// ------------------------------------------------------------------ diagrams
function render() {
  const dirs = [...(process.env.NODE_PATH || "").split(path.delimiter), ...module.paths].filter(Boolean);
  const cli = dirs.map((d) => path.join(d, "@mermaid-js", "mermaid-cli", "src", "cli.js")).find((f) => fs.existsSync(f));
  if (!cli) throw new Error("@mermaid-js/mermaid-cli not found (NODE_PATH)");
  const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "mmd-"));
  const browser = process.env.CHROME_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  fs.writeFileSync(path.join(tmp, "pp.json"), JSON.stringify({ executablePath: browser, args: ["--no-sandbox"] }));
  fs.writeFileSync(path.join(tmp, "cfg.json"), JSON.stringify({ theme: "neutral", fontFamily: FONT, er: { fontSize: 13 } }));
  for (const f of fs.readdirSync(DIR).filter((f) => f.endsWith(".mmd"))) {
    const png = path.join(DIR, f.replace(/\.mmd$/, ".png"));
    execFileSync(process.execPath, [cli, "-i", path.join(DIR, f), "-o", png, "-s", "3", "-b", "white",
      "-p", path.join(tmp, "pp.json"), "-c", path.join(tmp, "cfg.json"), "-q"], { stdio: "inherit" });
    console.log("rendered", path.basename(png));
  }
}

function pngSize(file) {
  const b = fs.readFileSync(file);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

// ------------------------------------------------------------------ inline
function runs(text, base = {}) {
  const out = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(new TextRun({ text: text.slice(last, m.index), ...base }));
    const t = m[0];
    if (t.startsWith("`")) out.push(new TextRun({ text: t.slice(1, -1), font: MONO, ...base, size: (base.size || 21) - 1 }));
    else if (t.startsWith("**")) out.push(new TextRun({ text: t.slice(2, -2), ...base, bold: true }));
    else out.push(new TextRun({ text: t.replace(/^\[([^\]]+)\].*$/, "$1"), ...base }));
    last = m.index + t.length;
  }
  if (last < text.length) out.push(new TextRun({ text: text.slice(last), ...base }));
  return out;
}

// ------------------------------------------------------------------ tables
const BORDER = { style: BorderStyle.SINGLE, size: 4, color: "BFBFBF" };
const BORDERS = { top: BORDER, bottom: BORDER, left: BORDER, right: BORDER };

function splitRow(line) {
  return line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function table(lines, width) {
  const rows = lines.filter((l, i) => i !== 1).map(splitRow);
  const n = rows[0].length;
  // column widths from the longest content, the last (description) column gets the rest
  // (a column is at least as wide as its longest word and its header, so short ids never break)
  const plain = (t) => (t || "").replace(/[`*]/g, "");
  const len = Array.from({ length: n }, (_, c) => Math.max(...rows.map((r) => plain(r[c]).length)));
  const word = Array.from({ length: n }, (_, c) => Math.max(...rows.map((r) => Math.max(...plain(r[c]).split(/\s+/).map((w) => w.length)))));
  const want = len.map((l, c) => Math.max(Math.min(l, 40), Math.min(word[c] + 2, 24), 5));
  const total = want.reduce((a, b) => a + b, 0);
  let cols = want.map((w) => Math.round((w / total) * width));
  cols[n - 1] = width - cols.slice(0, -1).reduce((a, b) => a + b, 0);
  return new Table({
    width: { size: width, type: WidthType.DXA },
    columnWidths: cols,
    rows: rows.map((r, i) => new TableRow({
      tableHeader: i === 0,
      cantSplit: true,
      children: cols.map((w, c) => new TableCell({
        width: { size: w, type: WidthType.DXA },
        borders: BORDERS,
        margins: { top: 40, bottom: 40, left: 80, right: 80 },
        shading: i === 0 ? { fill: "1F3864", type: ShadingType.CLEAR, color: "auto" }
          : (i % 2 === 0 ? { fill: "F2F2F2", type: ShadingType.CLEAR, color: "auto" } : undefined),
        children: [new Paragraph({ spacing: { before: 0, after: 0 },
          children: runs(r[c] || "", i === 0 ? { size: 17, bold: true, color: "FFFFFF" } : { size: 17 }) })],
      })),
    })),
  });
}

// ------------------------------------------------------------------ document
const PORTRAIT = { width: 12240, height: 15840 };              // US Letter
const MARGIN = 1080;                                            // 0.75 in
const PORTRAIT_W = PORTRAIT.width - 2 * MARGIN;                 // 10080 DXA = 7 in
const LANDSCAPE_W = PORTRAIT.height - 2 * MARGIN;               // 13680 DXA = 9.5 in

function image(file, alt, landscape) {
  const { w, h } = pngSize(file);
  const maxW = (landscape ? LANDSCAPE_W : PORTRAIT_W) / 1440 * 96;          // px at 96 dpi
  const maxH = ((landscape ? PORTRAIT.width : PORTRAIT.height) - 2 * MARGIN - 1300) / 1440 * 96;
  const k = Math.min(maxW / w, maxH / h);
  return [
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 60, line: 240, lineRule: LineRuleType.AUTO }, keepNext: true,
      children: [new ImageRun({ type: "png", data: fs.readFileSync(file),
        transformation: { width: Math.round(w * k), height: Math.round(h * k) }, altText: { title: alt, description: alt, name: alt } })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 240 },
      children: [new TextRun({ text: alt, italics: true, size: 18, color: "595959" })] }),
  ];
}

function build() {
  const md = fs.readFileSync(SRC, "utf8").replace(/\r/g, "").split("\n");
  const sections = [];            // {landscape, children}
  let cur = { landscape: false, children: [] };
  const push = (x) => (Array.isArray(x) ? cur.children.push(...x) : cur.children.push(x));
  let title = "", i = 0, numbered = 0;

  // title, intro paragraph, then a generated table of contents instead of the Markdown one
  while (i < md.length) {
    const l = md[i];
    if (l.startsWith("# ")) { title = l.slice(2); i++; continue; }
    if (l === "Contents") { while (i < md.length && md[i] !== "" ) i++; i++; while (/^\d+\. /.test(md[i])) i++; continue; }
    if (l.startsWith("## ") || l === "---") break;
    if (l.trim() === "") { i++; continue; }
    let p = l; i++;
    while (i < md.length && md[i].trim() !== "" && !/^(#|\||- |\d+\. |Contents$)/.test(md[i])) p += " " + md[i++].trim();
    push(new Paragraph({ spacing: { after: 160 }, children: runs(p) }));
  }
  cur.children.unshift(
    new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun(title)] }),
    new Paragraph({ spacing: { after: 360 }, children: [new TextRun({ text: "dix - diagrams and data dictionary", size: 26, color: "595959" })] }),
  );
  push(new Paragraph({ spacing: { before: 240 }, children: [new TextRun({ text: "Contents", bold: true, size: 28 })] }));
  push(new TableOfContents("Contents", { hyperlink: true, headingStyleRange: "1-2" }));

  for (; i < md.length;) {
    const l = md[i];
    if (l.trim() === "" || l === "---") { i++; continue; }
    if (l.startsWith("#### ")) { push(new Paragraph({ heading: HeadingLevel.HEADING_3, children: runs(l.slice(5)) })); cur.heading = cur.children.length - 1; i++; continue; }
    if (l.startsWith("### ")) { push(new Paragraph({ heading: HeadingLevel.HEADING_2, children: runs(l.slice(4)) })); cur.heading = cur.children.length - 1; i++; continue; }
    if (l.startsWith("## ")) {
      push(new Paragraph({ heading: HeadingLevel.HEADING_1, pageBreakBefore: cur.children.length > 0, children: runs(l.slice(3)) }));
      cur.heading = cur.children.length - 1; i++; continue;
    }
    const img = l.match(/^!\[([^\]]*)\]\(([^)]+)\)/);
    if (img) {
      const file = path.join(path.dirname(SRC), img[2]);
      const { w, h } = pngSize(file);
      if (w / h > 1.25) {         // wide diagram: its own landscape page, with the heading above it
        const heading = cur.heading === cur.children.length - 1 ? cur.children.pop() : null;
        if (cur.children.length) sections.push(cur);
        cur = { landscape: true, children: [] };
        if (heading) push(heading);
        push(image(file, img[1], true));
        sections.push(cur);
        cur = { landscape: false, children: [] };
      } else push(image(file, img[1], false));
      i++; continue;
    }
    if (l.startsWith("|")) {
      const rows = [];
      while (i < md.length && md[i].startsWith("|")) rows.push(md[i++]);
      push(table(rows, cur.landscape ? LANDSCAPE_W : PORTRAIT_W));
      push(new Paragraph({ spacing: { after: 120 }, children: [] }));
      continue;
    }
    const li = l.match(/^(- |\d+\. )(.*)$/);
    if (li) {
      let t = li[2]; i++;
      while (i < md.length && /^ {2,}\S/.test(md[i])) t += " " + md[i++].trim();
      const ordered = /\d/.test(li[1]);
      if (ordered && li[1] === "1. ") numbered++;
      push(new Paragraph({ numbering: { reference: ordered ? "numbers" : "bullets", level: 0, instance: ordered ? numbered : undefined },
        spacing: { after: 60 }, children: runs(t) }));
      continue;
    }
    let p = l; i++;
    while (i < md.length && md[i].trim() !== "" && !/^(#|\||- |\d+\. |!\[|---$)/.test(md[i])) p += " " + md[i++].trim();
    push(new Paragraph({ spacing: { after: 140 }, children: runs(p) }));
  }
  if (cur.children.length) sections.push(cur);

  const header = new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT,
    children: [new TextRun({ text: title, size: 16, color: "808080" })] })] });
  const footer = new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER,
    children: [new TextRun({ text: "OSSO Foundation - GPL-3.0-or-later - page ", size: 16, color: "808080" }),
      new TextRun({ children: [PageNumber.CURRENT], size: 16, color: "808080" })] })] });

  const H = (size, before, after, color) => ({ run: { font: FONT, size, bold: true, color },
    paragraph: { spacing: { before, after }, keepNext: true, keepLines: true } });
  return new Document({
    creator: "Mario Yandar",
    title,
    description: "Diagrams and data dictionary of the dix database",
    features: { updateFields: true },
    styles: {
      default: { document: { run: { font: FONT, size: 21 }, paragraph: { spacing: { line: 264, lineRule: LineRuleType.AUTO } } } },
      paragraphStyles: [
        { id: "Title", name: "Title", basedOn: "Normal", next: "Normal", run: { font: FONT, size: 48, bold: true, color: "1F3864" },
          paragraph: { spacing: { before: 1200, after: 120 } } },
        { id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true, ...H(32, 0, 200, "1F3864"),
          paragraph: { spacing: { before: 0, after: 200 }, keepNext: true, keepLines: true, outlineLevel: 0 } },
        { id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true, ...H(26, 300, 120, "2F5496"),
          paragraph: { spacing: { before: 300, after: 120 }, keepNext: true, keepLines: true, outlineLevel: 1 } },
        { id: "Heading3", name: "Heading 3", basedOn: "Normal", next: "Normal", quickFormat: true, ...H(22, 240, 80, "2F5496"),
          paragraph: { spacing: { before: 240, after: 80 }, keepNext: true, keepLines: true, outlineLevel: 2 } },
      ],
    },
    numbering: { config: [
      { reference: "bullets", levels: [{ level: 0, format: LevelFormat.BULLET, text: "\u2022", alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 360, hanging: 260 } } } }] },
      { reference: "numbers", levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 360, hanging: 300 } } } }] },
    ] },
    sections: sections.map((s) => ({
      properties: { page: { size: { ...PORTRAIT, orientation: s.landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
        margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN } } },
      headers: { default: header }, footers: { default: footer },
      children: s.children,
    })),
  });
}

(async () => {
  if (process.argv.includes("--render")) render();
  fs.writeFileSync(OUT, await Packer.toBuffer(build()));
  console.log("wrote", OUT);
})();

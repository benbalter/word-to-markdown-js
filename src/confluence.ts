// Markdown → Confluence wiki markup (h1., *bold*, ||header||, {code}…), the
// syntax Confluence's Insert → Markup → "Confluence wiki" dialog and its
// Data Center editors accept. It runs on the converter's finished Markdown, so
// every fix the pipeline makes (list starts, merged cells, bookmark links,
// footnotes) carries over, and the web page can switch formats without
// converting again.
//
// Written here rather than taken from npm: the maintained converters
// (@shogobg/markdown2confluence and its forks) need Node's `querystring`,
// escape nothing in prose (so a literal `{name}` becomes a broken macro and
// `[x]` a link), mangle inline <sup>, and drop footnotes. This parses with
// the remark packages the page's preview already loads, so the browser
// downloads no new parser.
import type {
  Blockquote,
  Literal,
  Nodes,
  PhrasingContent,
  Root,
  RootContent,
  Table,
  List,
  ListItem,
} from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { extensionForContentType } from './image-types.js';

const processor = unified().use(remarkParse).use(remarkGfm);

/**
 * Wiki markup written out verbatim, for a `transform` to put in the tree
 * (a macro like `{jira:KEY}`, a mention like `[~name]`). Parsing never makes
 * one, so a document's own text can't become markup through it.
 */
export interface WikiMarkup extends Literal {
  type: 'wikiMarkup';
}

declare module 'mdast' {
  interface PhrasingContentMap {
    wikiMarkup: WikiMarkup;
  }
  interface RootContentMap {
    wikiMarkup: WikiMarkup;
  }
  interface BlockContentMap {
    wikiMarkup: WikiMarkup;
  }
}

export interface ConfluenceOptions {
  /**
   * `jira` writes for Jira's wiki renderer, which has no `{info}`-style
   * panels: GitHub alerts become a titled `{panel}` there.
   */
  target?: 'confluence' | 'jira';
  /**
   * Edit the parsed Markdown (mdast) before it's written, for markup the
   * converter doesn't know, such as macros. Nodes of type `wikiMarkup` are
   * written verbatim.
   */
  transform?: (tree: Root) => void;
}

// An inline run is built as pieces so a formatting marker can see the
// characters on both sides of it once the whole run is assembled: Confluence
// only honors `*bold*` at word boundaries, and mid-word needs `{*}bold{*}`.
type Piece =
  | { kind: 'text'; value: string }
  | { kind: 'mark'; marker: string; pair: { braced: boolean } };

interface Context {
  // Images numbered in document order, as image extraction names them
  // (image1.png, image2.jpg, …), so an inline image's attachment name matches
  // the file in a "Download .zip".
  images: number;
  // Link reference definitions ([text][ref]), by identifier.
  definitions: Map<string, { url: string; title?: string | null }>;
  inTable: boolean;
  target: 'confluence' | 'jira';
}

const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/;

// Confluence turns these into icons: (i), (/), (x), (!), :), ;) and so on.
const EMOTICON =
  /^(?:\((?:[yni/x!+\-?*]|on|off|\*[rgby]|flag|flagoff)\)|[:;][)(PpDd])/;

// Escape prose so Confluence shows it literally. Braces would open a macro,
// brackets a link, a pipe a table cell, `!x!` an image. Braces and brackets
// become entities: Confluence's converter rejects a paragraph with `\[` in
// it (showing it as "unmigrated wiki markup"), and `\{\{x\}\}` is still
// monospace. The formatting
// characters are escaped only where they could open or close formatting, so
// "word-to-markdown" stays readable. A backslash escapes the next character
// and `\\` is a line break, so a literal one is an entity.
function escapeText(value: string): string {
  // A soft line break inside a paragraph is a visible break in wiki markup.
  const text = value.replace(/[ \t]*\n[ \t]*/g, ' ');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const prev = text[i - 1];
    const next = text[i + 1];
    switch (ch) {
      case '\\':
        out += '&#92;';
        continue;
      case '{':
      case '}':
      case '[':
      case ']':
        out += `&#${ch.charCodeAt(0)};`;
        continue;
      case '|':
        out += '\\|';
        continue;
      case '!':
        out += next !== undefined && !SPACE.test(next) ? '\\!' : ch;
        continue;
      case '?':
        out += prev === '?' ? '\\?' : ch;
        continue;
      case '&':
        out += /^&#?\w+;/.test(text.slice(i)) ? '&amp;' : ch;
        continue;
      case '(':
      case ':':
      case ';':
        // An entity, not a backslash: Confluence shows the one in `\;`.
        out += EMOTICON.test(text.slice(i)) ? `&#${ch.charCodeAt(0)};` : ch;
        continue;
      case '*':
      case '_':
      case '-':
      case '+':
      case '^':
      case '~': {
        const prevWord = prev !== undefined && WORD.test(prev);
        const nextWord = next !== undefined && WORD.test(next);
        const prevSpace = prev === undefined || SPACE.test(prev);
        const nextSpace = next === undefined || SPACE.test(next);
        const couldOpen = !nextSpace && !prevWord;
        const couldClose = !prevSpace && !nextWord;
        out += couldOpen || couldClose ? `\\${ch}` : ch;
        continue;
      }
      default:
        out += ch;
    }
  }
  return out;
}

// Inside {{monospace}} Confluence still reads markup, so anything that isn't
// a letter, digit, or space becomes an entity.
function escapeCode(value: string): string {
  return value
    .replace(/\s*\n\s*/g, ' ')
    .replace(/[^\p{L}\p{N} ]/gu, (ch) => `&#${ch.codePointAt(0)};`);
}

// A line that starts like a list, heading, quote, or rule would become one.
// Confluence shows the backslash in `\h1.`, so a heading or quote marker's
// first letter becomes an entity instead.
function escapeLineStart(line: string): string {
  if (/^(?:h[1-6]|bq)\.\s/.test(line)) {
    return `&#${line.charCodeAt(0)};${line.slice(1)}`;
  }
  return /^(?:[#*-]+\s|----)/.test(line) ? `\\${line}` : line;
}

function wrap(marker: string, inner: Piece[]): Piece[] {
  if (inner.length === 0) return [];
  const pair = { braced: false };
  return [
    { kind: 'mark', marker, pair },
    ...inner,
    { kind: 'mark', marker, pair },
  ];
}

const BLOCK_TAGS = new Set([
  'details',
  'summary',
  'div',
  'p',
  'li',
  'dt',
  'dd',
  'td',
  'th',
  'tr',
]);

const HTML_MARKERS: Record<string, string> = {
  sup: '^',
  sub: '~',
  u: '+',
  ins: '+',
  del: '-',
  s: '-',
  strike: '-',
};

// A link or image target, with what would end the link escaped.
function safeUrl(url: string): string {
  return url
    .replace(/\\/g, '%5C')
    .replace(/[\s\p{Cc}]/gu, (ch) =>
      encodeURIComponent(ch).replace(/^%(?=.$)/, '%0'),
    )
    .replace(/\|/g, '%7C')
    .replace(/\]/g, '%5D')
    .replace(/!/g, '%21')
    .replace(/\{/g, '%7B')
    .replace(/\}/g, '%7D');
}

// Schemes a link or image may use, besides relative paths and #anchors. A
// document is untrusted input, so `javascript:` and friends become plain text.
const SAFE_SCHEME = /^(?:https?|mailto):/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// Browsers drop tabs, newlines, and other control characters inside a URL,
// so `java\tscript:` is still javascript: and is judged without them.
function allowedUrl(url: string): boolean {
  const bare = url.replace(/[\s\p{Cc}]/gu, '');
  return !HAS_SCHEME.test(bare) || SAFE_SCHEME.test(bare);
}

// Code can't be escaped inside {code} or {noformat}, so a `{code}` or
// `{noformat}` in the code itself would end the block and let the rest run as
// markup. A zero-width space after the brace keeps it from matching and shows
// nothing.
function verbatim(value: string): string {
  return value.replace(/\{(code|noformat)/gi, '{\u200B$1');
}

function imageTarget(url: string, ctx: Context): string {
  const data = /^data:([^;,]+)[;,]/i.exec(url);
  if (data) {
    // Only inline images count, as extraction numbers only those.
    ctx.images++;
    return `image${ctx.images}.${extensionForContentType(data[1])}`;
  }
  // Confluence attachment names are flat: images/image1.png is attached as
  // image1.png.
  if (!HAS_SCHEME.test(url)) return safeUrl(url.split('/').pop() || url);
  return safeUrl(url);
}

function link(text: Piece[], url: string): Piece[] {
  if (!allowedUrl(url)) return text;
  const label = finalize(text);
  const target = safeUrl(url);
  return [
    {
      kind: 'text',
      value:
        label && label !== escapeText(url)
          ? `[${label}|${target}]`
          : `[${target}]`,
    },
  ];
}

function inline(nodes: PhrasingContent[], ctx: Context): Piece[] {
  const pieces: Piece[] = [];
  // Open inline HTML tags (<sup>…</sup> arrive as separate nodes), so each
  // closing tag reuses its opening marker's pair.
  const open: { tag: string; pair: { braced: boolean } }[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        pieces.push({ kind: 'text', value: escapeText(node.value) });
        break;
      case 'wikiMarkup':
        pieces.push({ kind: 'text', value: node.value });
        break;
      case 'strong':
        pieces.push(...wrap('*', inline(node.children, ctx)));
        break;
      case 'emphasis':
        pieces.push(...wrap('_', inline(node.children, ctx)));
        break;
      case 'delete':
        pieces.push(...wrap('-', inline(node.children, ctx)));
        break;
      case 'inlineCode':
        pieces.push({ kind: 'text', value: `{{${escapeCode(node.value)}}}` });
        break;
      case 'break':
        pieces.push({ kind: 'text', value: ctx.inTable ? ' \\\\ ' : '\n' });
        break;
      case 'link':
        pieces.push(...link(inline(node.children, ctx), node.url));
        break;
      case 'linkReference': {
        const definition = ctx.definitions.get(node.identifier);
        const children = inline(node.children, ctx);
        pieces.push(
          ...(definition ? link(children, definition.url) : children),
        );
        break;
      }
      case 'image':
      case 'imageReference': {
        const url =
          node.type === 'image'
            ? node.url
            : ctx.definitions.get(node.identifier)?.url;
        if (!url || !(allowedUrl(url) || /^data:image\//i.test(url))) break;
        const alt = (node.alt ?? '').replace(/["|!\n]/g, ' ').trim();
        const target = imageTarget(url, ctx);
        pieces.push({
          kind: 'text',
          value: alt ? `!${target}|alt="${alt}"!` : `!${target}!`,
        });
        break;
      }
      case 'footnoteReference':
        // Confluence has no footnotes: a superscript number, matching the
        // numbered notes at the end.
        pieces.push(
          ...wrap('^', [
            { kind: 'text', value: escapeText(node.label ?? node.identifier) },
          ]),
        );
        break;
      case 'html': {
        const tag = /^<(\/?)([a-z]+)\b[^>]*?(\/?)>$/i.exec(node.value.trim());
        if (!tag) break;
        const name = tag[2].toLowerCase();
        if (name === 'br') {
          pieces.push({ kind: 'text', value: ctx.inTable ? ' \\\\ ' : '\n' });
          break;
        }
        const marker = HTML_MARKERS[name];
        if (!marker) {
          // A dropped block tag still separates its text from the next word
          // (<summary>More</summary>hidden).
          if (BLOCK_TAGS.has(name)) pieces.push({ kind: 'text', value: ' ' });
          break;
        }
        if (tag[1]) {
          const index = open.map((entry) => entry.tag).lastIndexOf(name);
          if (index === -1) break;
          const [{ pair }] = open.splice(index, 1);
          pieces.push({ kind: 'mark', marker, pair });
        } else {
          const pair = { braced: false };
          open.push({ tag: name, pair });
          pieces.push({ kind: 'mark', marker, pair });
        }
        break;
      }
      default:
        break;
    }
  }
  return pieces;
}

// Join a run's pieces, bracing each formatting pair that touches a letter or
// digit on the outside (Confluence: "add braces around the markup" mid-word).
function finalize(pieces: Piece[]): string {
  const text = (index: number, step: 1 | -1): string | undefined => {
    for (let i = index + step; i >= 0 && i < pieces.length; i += step) {
      const piece = pieces[i];
      if (piece.kind === 'text' && piece.value) {
        return step === 1
          ? piece.value[0]
          : piece.value[piece.value.length - 1];
      }
      if (piece.kind === 'mark') return undefined;
    }
    return undefined;
  };
  // Each pair is seen twice, opening then closing.
  const seen = new Set<{ braced: boolean }>();
  for (const [index, piece] of pieces.entries()) {
    if (piece.kind !== 'mark') continue;
    const outside = seen.has(piece.pair) ? text(index, 1) : text(index, -1);
    seen.add(piece.pair);
    if (outside !== undefined && WORD.test(outside)) piece.pair.braced = true;
  }
  return pieces
    .map((piece) =>
      piece.kind === 'text'
        ? piece.value
        : piece.pair.braced
          ? `{${piece.marker}}`
          : piece.marker,
    )
    .join('');
}

function phrasing(nodes: PhrasingContent[], ctx: Context): string {
  return finalize(inline(nodes, ctx));
}

function list(node: List, prefix: string, ctx: Context): string {
  const marker = prefix + (node.ordered ? '#' : '*');
  return node.children.map((item) => listItem(item, marker, ctx)).join('\n');
}

const TASK = { true: '(/) ', false: '☐ ' };

// A wiki list item's text is one line, its paragraphs joined with line
// breaks. Anything else it holds ({code}, a table, a quote, a nested list)
// starts on the next line with no blank line before it, which keeps it inside
// the item; text after such a block opens with a line break.
function listItem(item: ListItem, marker: string, ctx: Context): string {
  const lines = [
    `${marker} ${item.checked == null ? '' : TASK[`${item.checked}`]}`,
  ];
  let afterBlock = false;
  for (const child of item.children) {
    if (child.type === 'paragraph' || child.type === 'heading') {
      const text = block(child, ctx).replace(/\n+/g, ' \\\\ ');
      if (afterBlock) lines.push(`\\\\ ${text}`);
      else if (lines.length === 1 && lines[0].endsWith(' ')) lines[0] += text;
      else lines[lines.length - 1] += ` \\\\ ${text}`;
      afterBlock = false;
      continue;
    }
    const rendered =
      child.type === 'list' ? list(child, marker, ctx) : block(child, ctx);
    if (!rendered) continue;
    // Blank lines inside a block are fine, but not between it and the item.
    // A bare marker isn't an item, so a block that comes first shares its line.
    if (child.type !== 'list' && lines.length === 1 && lines[0].endsWith(' ')) {
      lines[0] += rendered;
    } else lines.push(rendered);
    afterBlock = child.type !== 'list';
  }
  lines[0] = lines[0].trimEnd();
  return lines.join('\n');
}

function table(node: Table, ctx: Context): string {
  const inTable = ctx.inTable;
  ctx.inTable = true;
  const rows = node.children.map((row, index) => {
    const separator = index === 0 ? '||' : '|';
    const cells = row.children.map(
      (cell) => phrasing(cell.children, ctx).trim() || ' ',
    );
    return `${separator}${cells.join(separator)}${separator}`;
  });
  ctx.inTable = inTable;
  return rows.join('\n');
}

// A Confluence {code} language, or undefined for one it doesn't highlight
// (an unknown language is an error there, so those get {noformat}).
const LANGUAGES: Record<string, string> = {
  actionscript: 'actionscript3',
  actionscript3: 'actionscript3',
  applescript: 'applescript',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  'c#': 'c#',
  cs: 'c#',
  csharp: 'c#',
  c: 'cpp',
  'c++': 'cpp',
  cpp: 'cpp',
  css: 'css',
  coldfusion: 'coldfusion',
  delphi: 'delphi',
  pascal: 'delphi',
  diff: 'diff',
  patch: 'diff',
  erlang: 'erlang',
  groovy: 'groovy',
  html: 'html',
  xml: 'xml',
  java: 'java',
  javafx: 'javafx',
  javascript: 'javascript',
  js: 'javascript',
  perl: 'perl',
  php: 'php',
  powershell: 'powershell',
  ps1: 'powershell',
  python: 'python',
  py: 'python',
  ruby: 'ruby',
  rb: 'ruby',
  sass: 'sass',
  scss: 'sass',
  scala: 'scala',
  sql: 'sql',
  vb: 'vb',
  yaml: 'yaml',
  yml: 'yaml',
};

function block(node: RootContent, ctx: Context): string {
  switch (node.type) {
    case 'paragraph': {
      // A LaTeX block ($$…$$, from a Word equation) stays verbatim.
      const only = node.children.length === 1 ? node.children[0] : undefined;
      if (only?.type === 'text' && /^\$\$[\s\S]*\$\$$/.test(only.value)) {
        return `{noformat}\n${verbatim(only.value)}\n{noformat}`;
      }
      return phrasing(node.children, ctx)
        .split('\n')
        .map(escapeLineStart)
        .join('\n');
    }
    case 'heading':
      return `h${node.depth}. ${phrasing(node.children, ctx)}`;
    case 'thematicBreak':
      return '----';
    case 'blockquote':
      return (
        alert(node, ctx) ?? `{quote}\n${blocks(node.children, ctx)}\n{quote}`
      );
    case 'wikiMarkup':
      return node.value;
    case 'code': {
      const language = LANGUAGES[(node.lang ?? '').toLowerCase()];
      return language
        ? `{code:language=${language}}\n${verbatim(node.value)}\n{code}`
        : `{noformat}\n${verbatim(node.value)}\n{noformat}`;
    }
    case 'list':
      return list(node, '', ctx);
    case 'table':
      return table(node, ctx);
    case 'html':
      // Block HTML has no wiki equivalent: keep its text, but not comments,
      // whose text was never shown (and may hold a ">").
      return escapeText(
        node.value
          .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
      );
    default:
      return '';
  }
}

// GitHub alerts (> [!NOTE] alone on the quote's first line) as panels.
const ALERTS: Record<string, [macro: string, title: string]> = {
  NOTE: ['info', 'Note'],
  TIP: ['tip', 'Tip'],
  IMPORTANT: ['note', 'Important'],
  WARNING: ['warning', 'Warning'],
  CAUTION: ['warning', 'Caution'],
};

function alert(node: Blockquote, ctx: Context): string | undefined {
  const [first, ...rest] = node.children;
  const lead = first?.type === 'paragraph' ? first.children[0] : undefined;
  if (first?.type !== 'paragraph' || lead?.type !== 'text') return undefined;
  const match = /^\[!(\w+)\][ \t]*(?:\n|$)/.exec(lead.value);
  const kind = match && ALERTS[match[1].toUpperCase()];
  if (!match || !kind) return undefined;
  const remaining = [
    { ...lead, value: lead.value.slice(match[0].length) },
    ...first.children.slice(1),
  ].filter((child) => child.type !== 'text' || child.value !== '');
  const body = blocks(
    remaining.length ? [{ ...first, children: remaining }, ...rest] : rest,
    ctx,
  );
  const [macro, title] = kind;
  return ctx.target === 'jira'
    ? `{panel:title=${title}}\n${body}\n{panel}`
    : `{${macro}}\n${body}\n{${macro}}`;
}

function blocks(nodes: RootContent[], ctx: Context): string {
  return nodes
    .map((node) => block(node, ctx))
    .filter((text) => text !== '')
    .join('\n\n');
}

// Collect link reference definitions, which can appear anywhere.
function collectDefinitions(node: Nodes, ctx: Context): void {
  if (node.type === 'definition') {
    ctx.definitions.set(node.identifier, { url: node.url, title: node.title });
  }
  if ('children' in node) {
    for (const child of node.children) collectDefinitions(child, ctx);
  }
}

/**
 * Convert Markdown (GitHub-flavored, as the converter produces it) to
 * Confluence wiki markup. Footnotes become superscript numbers with the notes
 * listed at the end, inline images are named `image1.png`, `image2.jpg`, … in
 * document order (as `images: 'extract'` names the files to attach), and
 * ordered lists lose any start number, which wiki markup can't express.
 * Task list items get a tick or an empty box, and GitHub alerts become panels.
 */
export function toConfluenceWiki(
  markdown: string,
  options: ConfluenceOptions = {},
): string {
  const tree = processor.parse(markdown) as Root;
  options.transform?.(tree);
  const ctx: Context = {
    images: 0,
    definitions: new Map(),
    inTable: false,
    target: options.target ?? 'confluence',
  };
  collectDefinitions(tree, ctx);
  const body = tree.children.filter(
    (node) => node.type !== 'footnoteDefinition',
  );
  const notes = tree.children.flatMap((node) =>
    node.type === 'footnoteDefinition'
      ? [
          `^${escapeText(node.label ?? node.identifier)}^ ${blocks(
            node.children,
            ctx,
          ).replace(/\n+/g, ' \\\\ ')}`,
        ]
      : [],
  );
  return [blocks(body, ctx), ...(notes.length ? ['----', ...notes] : [])]
    .filter((text) => text !== '')
    .join('\n\n');
}

// Builds the teacher's "score and feedback" Word document (.docx) for one scored essay:
// the prompt, the four scores, the general comment, the feedback per criterion (Markdown),
// the essay with the wrong words struck through and the corrections after them, and the error
// list. Pure code (no DOM), so it is unit tested; the browser only has to download the bytes.
import { marked, type Token, type Tokens } from 'marked';
import {
  CRITERIA,
  CRITERION_SHORT,
  criterionLabel,
  type Criterion,
  type TaskType,
} from '../../shared/constants';
import { formatBand, formatComponentBand } from '../../shared/band';
import { inlineLayout } from '../../shared/inlineLayout';
import { buildZip } from './zipWriter';

export interface FeedbackDocError {
  category: string;
  criterion: Criterion | null;
  excerpt: string;
  start: number | null;
  end: number | null;
  correction: string;
  note: string;
}

export interface FeedbackDocInput {
  studentName: string;
  className: string;
  taskType: TaskType;
  /** "Diagram type: Process" or "Topic: Health · Essay type: Discussion". */
  categoryLine: string;
  wordCount: number;
  /** Already formatted, e.g. "2026-11-05"; '' hides it. */
  submitted: string;
  scored: string;
  prompt: string;
  criteria: Record<Criterion, number>;
  overall: number;
  generalComment: string;
  feedback: Record<Criterion, string>;
  body: string;
  errors: FeedbackDocError[];
}

// Same colours as the website: red TA/TR, orange CC, blue LR, purple GRA.
const COLOR: Record<Criterion, { main: string; soft: string }> = {
  task: { main: 'B91C1C', soft: 'FEF2F2' },
  coherence: { main: 'C2410C', soft: 'FFF7ED' },
  lexical: { main: '1D4ED8', soft: 'EFF6FF' },
  grammar: { main: '7E22CE', soft: 'FAF5FF' },
};
const NEUTRAL = { main: '374151', soft: 'F3F4F6' };
const GREEN = '15803D';
const GREEN_SOFT = 'DCFCE7';
const GREY = '6B7280';

// ---------- WordprocessingML helpers ----------

// Characters XML 1.0 cannot hold would make Word report a corrupt file.
// eslint-disable-next-line no-control-regex
const XML_BAD = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

export function xmlEscape(text: string): string {
  return text
    .replace(XML_BAD, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface RunProps {
  b?: boolean;
  i?: boolean;
  strike?: boolean;
  underline?: boolean;
  color?: string;
  fill?: string;
  size?: number; // half-points
  mono?: boolean;
}

function run(text: string, p: RunProps = {}): string {
  if (text === '') return '';
  const props =
    (p.mono ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : '') +
    (p.b ? '<w:b/><w:bCs/>' : '') +
    (p.i ? '<w:i/><w:iCs/>' : '') +
    (p.strike ? '<w:strike/>' : '') +
    (p.color ? `<w:color w:val="${p.color}"/>` : '') +
    (p.size ? `<w:sz w:val="${p.size}"/><w:szCs w:val="${p.size}"/>` : '') +
    (p.underline ? '<w:u w:val="single"/>' : '') +
    (p.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${p.fill}"/>` : '');
  const parts = text.split('\n');
  const inner = parts
    .map(
      (part, idx) =>
        `${idx > 0 ? '<w:br/>' : ''}<w:t xml:space="preserve">${xmlEscape(part)}</w:t>`,
    )
    .join('');
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}${inner}</w:r>`;
}

interface ParaProps {
  style?: 'Title' | 'Heading1' | 'Heading2';
  before?: number;
  after?: number;
  left?: number;
  hanging?: number;
  keepNext?: boolean;
  keepLines?: boolean;
  fill?: string;
  borderBottom?: string;
}

function para(runs: string, p: ParaProps = {}): string {
  const props =
    (p.style ? `<w:pStyle w:val="${p.style}"/>` : '') +
    (p.keepNext ? '<w:keepNext/>' : '') +
    (p.keepLines ? '<w:keepLines/>' : '') +
    (p.borderBottom
      ? `<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="2" w:color="${p.borderBottom}"/></w:pBdr>`
      : '') +
    (p.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${p.fill}"/>` : '') +
    (p.before !== undefined || p.after !== undefined
      ? `<w:spacing${p.before !== undefined ? ` w:before="${p.before}"` : ''}${p.after !== undefined ? ` w:after="${p.after}"` : ''}/>`
      : '') +
    (p.left !== undefined || p.hanging !== undefined
      ? `<w:ind w:left="${p.left ?? 0}"${p.hanging ? ` w:hanging="${p.hanging}"` : ''}/>`
      : '');
  return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${runs}</w:p>`;
}

function cell(width: number, content: string, fill?: string): string {
  return (
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>` +
    (fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : '') +
    `</w:tcPr>${content}</w:tc>`
  );
}

function scoreTable(input: FeedbackDocInput): string {
  const w1 = 6200;
  const w2 = 1800;
  const border = (name: string) =>
    `<w:${name} w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>`;
  const row = (label: string, band: string, opts: { head?: boolean; bold?: boolean } = {}) => {
    const fill = opts.head ? 'E5E7EB' : opts.bold ? 'F3F4F6' : undefined;
    const props = { b: opts.head || opts.bold };
    return (
      `<w:tr>` +
      cell(w1, para(run(label, props), { before: 40, after: 40 }), fill) +
      cell(w2, para(run(band, props), { before: 40, after: 40 }), fill) +
      `</w:tr>`
    );
  };
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${w1 + w2}" w:type="dxa"/>` +
    `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders>` +
    `<w:tblLayout w:type="fixed"/>` +
    `<w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="${w1}"/><w:gridCol w:w="${w2}"/></w:tblGrid>` +
    row('Criterion', 'Band', { head: true }) +
    CRITERIA.map((c) =>
      row(criterionLabel(c, input.taskType), formatComponentBand(input.criteria[c])),
    ).join('') +
    row('Overall', formatBand(input.overall), { bold: true }) +
    `</w:tbl>`
  );
}

// ---------- Markdown → paragraphs ----------

interface InlineState {
  b?: boolean;
  i?: boolean;
  strike?: boolean;
  mono?: boolean;
  color?: string;
}

function inlineRuns(tokens: Token[] | undefined, state: InlineState, leadColor?: string): string {
  if (!tokens) return '';
  let out = '';
  tokens.forEach((t, index) => {
    switch (t.type) {
      case 'strong': {
        // Like the website: a bold label that starts the paragraph is the coloured lead-in.
        const lead = index === 0 && leadColor;
        out += inlineRuns((t as Tokens.Strong).tokens, {
          ...state,
          b: true,
          ...(lead ? { color: leadColor } : {}),
        });
        break;
      }
      case 'em':
        out += inlineRuns((t as Tokens.Em).tokens, { ...state, i: true });
        break;
      case 'del':
        out += inlineRuns((t as Tokens.Del).tokens, { ...state, strike: true });
        break;
      case 'codespan':
        out += run((t as Tokens.Codespan).text, { ...state, mono: true, fill: 'F3F4F6' });
        break;
      case 'br':
        out += run('\n', state);
        break;
      case 'link':
        out += inlineRuns((t as Tokens.Link).tokens, state);
        break;
      case 'escape':
        out += run((t as Tokens.Escape).text, state);
        break;
      default: {
        const withTokens = t as { tokens?: Token[]; text?: string; raw: string };
        if (withTokens.tokens && withTokens.tokens.length > 0) {
          out += inlineRuns(withTokens.tokens, state);
        } else {
          out += run(decodeEntities(withTokens.text ?? withTokens.raw), state);
        }
      }
    }
  });
  return out;
}

// marked keeps a few HTML entities in plain text tokens ("&quot;", "&amp;" …): put the characters back.
function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function blocks(tokens: Token[], indent: number, leadColor?: string): string {
  let out = '';
  for (const t of tokens) {
    switch (t.type) {
      case 'space':
      case 'hr':
        break;
      case 'heading':
        out += para(inlineRuns((t as Tokens.Heading).tokens, { b: true }, leadColor), {
          before: 120,
          after: 60,
          left: indent,
          keepNext: true,
        });
        break;
      case 'paragraph':
      case 'text':
        out += para(inlineRuns((t as Tokens.Paragraph).tokens ?? [t], {}, leadColor), {
          after: 100,
          left: indent,
        });
        break;
      case 'blockquote':
        out += blocks((t as Tokens.Blockquote).tokens, indent + 360, leadColor);
        break;
      case 'list': {
        const list = t as Tokens.List;
        let n = typeof list.start === 'number' ? list.start : 1;
        for (const item of list.items) {
          const marker = list.ordered ? `${n++}.` : '•';
          const [first, ...rest] = item.tokens;
          const firstTokens =
            first && (first.type === 'text' || first.type === 'paragraph')
              ? ((first as Tokens.Text).tokens ?? [first])
              : [];
          out += para(run(`${marker}\t`) + inlineRuns(firstTokens, {}, undefined), {
            after: 60,
            left: indent + 360,
            hanging: 360,
          });
          const others = firstTokens.length > 0 ? rest : item.tokens;
          out += blocks(others, indent + 360);
        }
        break;
      }
      case 'code':
        out += para(run((t as Tokens.Code).text, { mono: true }), {
          after: 100,
          left: indent,
          fill: 'F3F4F6',
        });
        break;
      default:
        out += para(run(decodeEntities(t.raw.trim())), { after: 100, left: indent });
    }
  }
  return out;
}

/** Feedback text is Markdown; leadColor colours a bold label that starts a paragraph. */
export function markdownToWordXml(text: string, leadColor?: string): string {
  if (!text.trim()) return '';
  const tokens = marked.lexer(text.replace(/\r\n/g, '\n'), { gfm: true, breaks: true });
  return blocks(tokens, 0, leadColor);
}

// ---------- The essay with corrections ----------

function correctedEssay(input: FeedbackDocInput, sorted: FeedbackDocError[]): string {
  const withIds = sorted.map((e, i) => ({ ...e, id: String(i) }));
  const pieces = inlineLayout(
    input.body,
    withIds.map((e) => ({ id: e.id, start: e.start, end: e.end, correction: e.correction })),
  );
  const byId = new Map(withIds.map((e) => [e.id, e]));

  // Build paragraphs: a line break in the essay starts a new paragraph.
  const paragraphs: string[] = [];
  let current = '';
  const flush = () => {
    // Empty lines are skipped: the paragraph spacing already separates the paragraphs.
    if (current !== '') paragraphs.push(para(current, { after: 120 }));
    current = '';
  };
  for (const piece of pieces) {
    if (piece.kind === 'text') {
      piece.text.split('\n').forEach((line, idx) => {
        if (idx > 0) flush();
        current += run(line);
      });
      continue;
    }
    const first = byId.get(piece.id);
    const color = first?.criterion ? COLOR[first.criterion] : NEUTRAL;
    const original = piece.original.replace(/\s*\n\s*/g, ' ');
    current += run(original, {
      color: color.main,
      fill: color.soft,
      strike: piece.struck,
      underline: !piece.struck,
    });
    if (piece.struck && piece.replacement) {
      current += run(` ${piece.replacement.replace(/\s*\n\s*/g, ' ')}`, {
        b: true,
        color: GREEN,
        fill: GREEN_SOFT,
      });
    }
  }
  flush();
  return paragraphs.join('');
}

function legend(): string {
  const items = CRITERIA.map(
    (c) =>
      run(` ${CRITERION_SHORT[c]} `, { b: true, color: COLOR[c].main, fill: COLOR[c].soft }) +
      run('  '),
  ).join('');
  return para(
    run('Highlight colours: ', { color: GREY, size: 20 }) +
      items +
      run('Struck-through words are wrong; the correction follows in green.', {
        color: GREY,
        size: 20,
      }),
    { after: 120, keepNext: true },
  );
}

function errorList(sorted: FeedbackDocError[]): string {
  return sorted
    .map((e, i) => {
      const color = e.criterion ? COLOR[e.criterion] : NEUTRAL;
      const head =
        run(`${i + 1}.\t`, { b: true }) +
        run(e.category || 'Uncategorised', { b: true, color: color.main }) +
        (e.criterion ? run(`  ${CRITERION_SHORT[e.criterion]}`, { color: GREY, size: 18 }) : '');
      const fix =
        run(`“${e.excerpt}”`, { color: color.main }) +
        run('  →  ') +
        run(e.correction, { b: true, color: GREEN });
      return (
        para(head, { before: 80, after: 20, left: 360, hanging: 360, keepNext: true }) +
        para(fix, { after: e.note ? 20 : 60, left: 360, keepNext: Boolean(e.note) }) +
        (e.note ? para(run(e.note, { i: true, color: GREY }), { after: 60, left: 360 }) : '')
      );
    })
    .join('');
}

// ---------- The document ----------

function heading(text: string, color?: { main: string }): string {
  return para(run(text, color ? { color: color.main } : {}), {
    style: 'Heading1',
    keepNext: true,
    ...(color ? { borderBottom: color.main } : {}),
  });
}

export function feedbackDocumentXml(input: FeedbackDocInput): string {
  const sorted = [...input.errors].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
  const taskNumber = input.taskType === 'task1_academic' ? '1' : '2';
  const who = input.className ? `${input.studentName} (${input.className})` : input.studentName;
  const dates = [
    input.submitted ? `Submitted: ${input.submitted}` : '',
    input.scored ? `Scored: ${input.scored}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const meta = (label: string, value: string) =>
    para(run(`${label}: `, { b: true }) + run(value), { after: 20 });

  let body = '';
  body += para(run(`Writing Task ${taskNumber}: Score and Feedback`), { style: 'Title' });
  body += meta('Student', who);
  if (input.categoryLine) body += para(run(input.categoryLine), { after: 20 });
  body += para(run(`Words: ${input.wordCount}`) + (dates ? run(` · ${dates}`) : ''), {
    after: 120,
  });

  body += heading('Task prompt');
  body += para(run(input.prompt, { i: true }), { after: 120 });

  body += heading('Your score');
  body += scoreTable(input);
  body += para('', { after: 60 });

  if (input.generalComment.trim()) {
    body += heading('Teacher’s general comment');
    body += markdownToWordXml(input.generalComment, NEUTRAL.main);
  }

  const hasFeedback = CRITERIA.some((c) => input.feedback[c].trim());
  if (hasFeedback) {
    body += heading('Feedback by criterion');
    for (const c of CRITERIA) {
      if (!input.feedback[c].trim()) continue;
      body += para(run(criterionLabel(c, input.taskType), { color: COLOR[c].main }), {
        style: 'Heading2',
        keepNext: true,
        borderBottom: COLOR[c].main,
      });
      body += markdownToWordXml(input.feedback[c], COLOR[c].main);
    }
  }

  body += heading(`Your essay with corrections (${sorted.length})`);
  body += legend();
  body += correctedEssay(input, sorted);

  if (sorted.length > 0) {
    body += heading(`Errors to fix (${sorted.length})`);
    body += errorList(sorted);
  }

  const sect =
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>';
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${body}${sect}</w:body></w:document>`
  );
}

const FONT = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/>';

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  `<w:docDefaults><w:rPrDefault><w:rPr>${FONT}<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB" w:eastAsia="en-GB" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>` +
  '<w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
  '<w:pPr><w:spacing w:after="160"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="111827"/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
  '<w:pPr><w:keepNext/><w:spacing w:before="280" w:after="100"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="111827"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
  '<w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>' +
  '</w:styles>';

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '</Types>';

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  '</Relationships>';

const DOC_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '</Relationships>';

function coreXml(title: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${xmlEscape(title)}</dc:title><dc:creator>IELTS Writing Portal</dc:creator>` +
    '</cp:coreProperties>'
  );
}

/** The finished .docx file as bytes. */
export function buildFeedbackDocx(input: FeedbackDocInput): Uint8Array {
  const enc = new TextEncoder();
  const file = (name: string, text: string) => ({ name, data: enc.encode(text) });
  return buildZip([
    file('[Content_Types].xml', CONTENT_TYPES),
    file('_rels/.rels', ROOT_RELS),
    file('word/document.xml', feedbackDocumentXml(input)),
    file('word/_rels/document.xml.rels', DOC_RELS),
    file('word/styles.xml', STYLES_XML),
    file('docProps/core.xml', coreXml(`${input.studentName} – feedback`)),
  ]);
}

/** "Vu-Duy-Khanh-Task2-feedback.docx": accents removed so the name works everywhere. */
export function feedbackFileName(studentName: string, taskType: TaskType): string {
  const slug = studentName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'Student'}-${taskType === 'task1_academic' ? 'Task1' : 'Task2'}-feedback.docx`;
}

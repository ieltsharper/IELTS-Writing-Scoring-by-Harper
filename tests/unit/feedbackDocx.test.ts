import { describe, expect, it } from 'vitest';
import {
  buildFeedbackDocx,
  feedbackDocumentXml,
  feedbackFileName,
  markdownToWordXml,
  xmlEscape,
  type FeedbackDocInput,
} from '../../src/ui/feedbackDocx';
import { documentXmlToText, readZipEntry } from '../../src/ui/docx';
import { buildZip, crc32 } from '../../src/ui/zipWriter';

const BODY =
  'Many companies invest in advertisement.\n\nThe core of argument is that people buy more.';

function input(overrides: Partial<FeedbackDocInput> = {}): FeedbackDocInput {
  const start = BODY.indexOf('advertisement');
  const start2 = BODY.indexOf('core of argument');
  return {
    studentName: 'Vũ Duy Khanh',
    className: 'IELTS 11',
    taskType: 'task2',
    categoryLine: 'Topic: Business · Essay type: Discussion',
    wordCount: 482,
    submitted: '2026-11-05',
    scored: '2026-11-06',
    prompt: 'Some people think A & B < C. Discuss both views.',
    criteria: { task: 6, coherence: 6.5, lexical: 6, grammar: 6.5 },
    overall: 6.5,
    generalComment: '**Điểm mạnh**: bố cục rõ ràng.\n\n- ý một\n- ý hai với **đậm**',
    feedback: {
      task: '**Điểm mạnh**: trả lời đủ ý. "quote" & more',
      coherence: '',
      lexical: '1. một\n2. hai',
      grammar: 'Dòng một\nDòng hai',
    },
    body: BODY,
    errors: [
      {
        category: 'Word form',
        criterion: 'lexical',
        excerpt: 'advertisement',
        start,
        end: start + 'advertisement'.length,
        correction: 'advertising',
        note: 'Danh từ không đếm được.',
      },
      {
        category: 'Article',
        criterion: 'grammar',
        excerpt: 'core of argument',
        start: start2,
        end: start2 + 'core of argument'.length,
        correction: 'core of the argument',
        note: '',
      },
      {
        category: 'Unplaced',
        criterion: null,
        excerpt: 'missing',
        start: null,
        end: null,
        correction: 'fixed',
        note: '',
      },
    ],
    ...overrides,
  };
}

describe('feedback docx', () => {
  it('writes a valid ZIP that the importer can read back', async () => {
    const bytes = buildFeedbackDocx(input());
    const xml = await readZipEntry(bytes, 'word/document.xml');
    expect(xml).not.toBeNull();
    for (const name of [
      '[Content_Types].xml',
      '_rels/.rels',
      'word/_rels/document.xml.rels',
      'word/styles.xml',
    ]) {
      expect(await readZipEntry(bytes, name)).not.toBeNull();
    }
    const text = documentXmlToText(new TextDecoder().decode(xml!));
    expect(text).toContain('Writing Task 2: Score and Feedback');
    expect(text).toContain('Vũ Duy Khanh (IELTS 11)');
    expect(text).toContain('Some people think A & B < C.');
  });

  it('computes the standard CRC-32', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(buildZip([]).length).toBe(22);
  });

  it('shows the scores, comments and feedback sections', () => {
    const text = documentXmlToText(feedbackDocumentXml(input()));
    expect(text).toContain('Task Response');
    expect(text).toContain('6.5');
    expect(text).toContain('Điểm mạnh: bố cục rõ ràng.');
    expect(text).toContain('•');
    expect(text).toContain('1.');
    // Quotes and ampersands in feedback come back as the plain characters.
    expect(text).toContain('"quote" & more');
    // A criterion without feedback has no section (it only appears in the score table); Task 1 would say Task Achievement.
    expect(text.split('Coherence and Cohesion').length - 1).toBe(1); // only in the score table
    expect(feedbackDocumentXml(input({ taskType: 'task1_academic' }))).toContain(
      'Task Achievement',
    );
  });

  it('strikes the wrong words, adds the correction and lists every error', () => {
    const xml = feedbackDocumentXml(input());
    const text = documentXmlToText(xml);
    expect(xml).toMatch(/<w:strike\/>.{0,200}advertisement/);
    expect(text).toContain('advertisement advertising');
    expect(text).toContain('core of argument core of the argument');
    expect(text).toContain('Errors to fix (3)');
    expect(text).toContain('“missing”  →  fixed');
    expect(text).toContain('Danh từ không đếm được.');
    // The essay's paragraphs stay separate.
    expect(text).toContain('advertising.\n\nThe');
  });

  it('keeps the document well-formed for odd characters', () => {
    expect(xmlEscape('a<b>&"c"\u0001d')).toBe('a&lt;b&gt;&amp;&quot;c&quot;d');
    const xml = feedbackDocumentXml(
      input({ prompt: 'Tab\tand <b>html</b> \u0000 & more', errors: [] }),
    );
    expect(xml).not.toContain('<b>html');
    expect(xml).toContain('&lt;b&gt;html&lt;/b&gt;');
    expect(documentXmlToText(xml)).not.toContain('Errors to fix');
  });

  it('turns markdown into paragraphs, lists and bold lead-ins', () => {
    const xml = markdownToWordXml('**Lead**: text *em* ~~gone~~\n\n1. a\n2. b', 'B91C1C');
    expect(xml).toContain('B91C1C');
    expect(xml).toContain('<w:i/>');
    expect(xml).toContain('<w:strike/>');
    expect(documentXmlToText(xml)).toContain('2.');
    expect(markdownToWordXml('   ')).toBe('');
  });

  it('names the file after the student without accents', () => {
    expect(feedbackFileName('Vũ Duy Khanh', 'task2')).toBe('Vu-Duy-Khanh-Task2-feedback.docx');
    expect(feedbackFileName('Đỗ Thị Ánh', 'task1_academic')).toBe('Do-Thi-Anh-Task1-feedback.docx');
    expect(feedbackFileName('???', 'task2')).toBe('Student-Task2-feedback.docx');
  });
});

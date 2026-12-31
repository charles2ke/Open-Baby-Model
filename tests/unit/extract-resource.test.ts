import { describe, expect, it, vi } from 'vitest';
import { extractText } from '../../server/src/lib/extract.js';
import { convertTextFile, FileTooLargeError } from '../../server/src/lib/formats.js';
import { sampleDocx, sampleZip } from '../sample-files.js';

describe('Office extraction resources', () => {
  it('trims Word table row endings without repeatedly searching a long semicolon run', async () => {
    const text = `A${';'.repeat(30_000)}X`;
    const replace = String.prototype.replace;
    let rowTrimCalls = 0;
    const spy = vi.spyOn(String.prototype, 'replace').mockImplementation(function (this: string, ...args) {
      if (String(args[0]) === String(/[;\s]+$/)) rowTrimCalls += 1;
      return replace.apply(this, args);
    });
    try {
      expect((await extractText(sampleDocx([], [[text, ' value; \u00a0']]))).text).toBe(`${text};  value`);
      expect(rowTrimCalls).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not expand sparse worksheet rows to their furthest column', async () => {
    const row = '<row><c r="XFD1"><v>x</v></c></row>';
    const workbook = sampleZip({ 'xl/worksheets/sheet1.xml': `<worksheet>${row.repeat(2000)}</worksheet>` });
    const spy = vi.spyOn(Array, 'from');
    try {
      expect((await extractText(workbook)).text).toBe(`Sheet 1\n${Array(2000).fill('[column 16384] x').join('\n')}`);
      expect(spy.mock.calls.filter(([value]) => Array.isArray(value) && value.length === 16384)).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves gaps, column order, overwritten cells and implicit columns', async () => {
    const workbook = sampleZip({
      'xl/worksheets/sheet1.xml': '<worksheet>' +
        '<row><c r="A1" t="str"><v>Name</v></c><c r="C1" t="str"><v>Extra</v></c></row>' +
        '<row><c r="C2"><v>old</v></c><c r="A2"><v>Ada</v></c><c r="C2"><v>new</v></c>' +
        '<c><v>implicit</v></c></row></worksheet>',
      'xl/worksheets/sheet2.xml': '<worksheet>' +
        '<row><c><v>Name</v></c><c><v>Value</v></c></row><row><c><v> </v></c></row>' +
        '<row><c r="B2"><v>two</v></c><c r="A2"><v>one</v></c><c r="D2"><v>extra</v></c></row>' +
        '</worksheet>',
    });
    expect(await extractText(workbook)).toEqual({
      text: 'Sheet 1\nName; [column 3] Extra\nAda; [column 3] new; implicit\nSheet 2\nName; Value\none; two; [column 4] extra',
      source: 'xlsx',
    });
  });

  it('keeps workbook byte limits cumulative and leaves CSV limits unchanged', async () => {
    const workbook = sampleZip({
      'xl/worksheets/sheet1.xml': '<worksheet><row><c><v>😀</v></c></row></worksheet>',
      'xl/worksheets/sheet2.xml': '<worksheet><row><c><v>😀</v></c></row></worksheet>',
    });
    const text = 'Sheet 1\n😀\nSheet 2\n😀';
    await expect(extractText(workbook, Buffer.byteLength(text))).resolves.toEqual({ text, source: 'xlsx' });
    await expect(extractText(workbook, Buffer.byteLength(text) - 1)).rejects.toBeInstanceOf(FileTooLargeError);
    expect(() => convertTextFile('a.csv', 'Label,Other\n😀,x', 10)).toThrow(FileTooLargeError);
  });

  it('limits UTF-8 output cumulatively while reading Word paragraphs and slide notes', async () => {
    const word = sampleDocx(['First 😀', 'Second paragraph']);
    const wordText = 'First 😀\nSecond paragraph';
    await expect(extractText(word, Buffer.byteLength(wordText))).resolves.toMatchObject({ text: wordText });
    await expect(extractText(word, Buffer.byteLength(wordText) - 1)).rejects.toBeInstanceOf(FileTooLargeError);

    const presentation = sampleZip({
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:t>Slide body</a:t></a:p></p:sld>',
      'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:t>Speaker note</a:t></a:p></p:notes>',
    });
    const presentationText = 'Slide 1\nSlide body\nSpeaker note';
    await expect(extractText(presentation, Buffer.byteLength(presentationText))).resolves.toMatchObject({
      text: presentationText,
    });
    await expect(extractText(presentation, Buffer.byteLength(presentationText) - 1)).rejects.toBeInstanceOf(
      FileTooLargeError,
    );
  });
});

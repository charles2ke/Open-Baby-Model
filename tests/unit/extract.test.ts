import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { extractText, reflow } from '../../server/src/lib/extract.js';
import { convertTextFile, FileError, FileTooLargeError, fileKind, rowsToText } from '../../server/src/lib/formats.js';
import { sampleDocx, sampleImage, samplePdf, sampleZip, scannedPdf } from '../sample-files.js';

describe('file kinds', () => {
  it('recognises files by their first bytes', () => {
    expect(fileKind(samplePdf([['x']]))).toBe('pdf');
    expect(fileKind(sampleZip({ a: 'b' }))).toBe('zip');
    expect(fileKind(sampleImage(['x']))).toBe('image');
    expect(fileKind(sampleImage(['x'], 'image/jpeg'))).toBe('image');
    expect(fileKind(Buffer.from('RIFF0000WEBP'))).toBe('image');
    expect(fileKind(Buffer.from('RIFF0000WAVE'))).toBeUndefined();
    expect(fileKind(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))).toBe('legacy-office');
    expect(fileKind(Buffer.from('plain text'))).toBeUndefined();
  });
});

describe('text conversions', () => {
  it('names each cell of a table by its column', () => {
    expect(convertTextFile('policies.csv', '\uFEFFPolicy;Premium;Note\nHome;240;\nCar;310;"No;\nclaims"')).toEqual({
      text: 'Policy; Premium; Note\nHome; 240\nCar; 310; No; claims',
      source: 'csv',
    });
    expect(rowsToText([['2024', '10'], ['2025', '20']])).toBe('2024; 10\n2025; 20');
    expect(rowsToText([['Name'], ['Ada', 'extra']])).toBe('Name\nAda; extra');
    expect(rowsToText([['Name'], [' '], ['Ada'], ['']])).toBe('Name\nAda');
    expect(rowsToText([])).toBe('');
  });

  it('limits the rendered CSV text', () => {
    expect(() => convertTextFile('table.csv', 'A,B\n😀,😀', 10)).toThrow(FileTooLargeError);
  });

  it('keeps an ambiguous all-text first CSV row as data', () => {
    expect(convertTextFile('people.csv', 'Alice,approved\nBob,denied').text).toBe(
      'Alice; approved\nBob; denied',
    );
  });

  it('keeps a text file that holds no columns as it is', () => {
    expect(convertTextFile('letter.csv', 'Dear Ada')).toEqual({ text: 'Dear Ada', source: 'text' });
    expect(convertTextFile('empty.tsv', '')).toEqual({ text: '', source: 'text' });
    expect(convertTextFile('README', '# not markdown')).toEqual({ text: '# not markdown', source: 'text' });
  });

  it('removes markup from Markdown', () => {
    const markdown = '# Home\n\n> Quote\n- [x] **Boiler** serviced\n:\n```\ncode\n```\n[policy](https://x.example)\n\n| Item | Cost |\n| --- | --- |\n| Roof | 900 |';
    const { text, source } = convertTextFile('notes.md', markdown);
    expect(source).toBe('markdown');
    expect(text.split('\n').filter(Boolean)).toEqual([
      'Home', 'Quote', 'Boiler serviced', ':', 'code', 'policy', 'Item; Cost', 'Roof; 900',
    ]);
  });

  it('keeps what was said in a transcript', () => {
    expect(convertTextFile('call.vtt', 'WEBVTT\n\n1\n00:00.000 --> 00:02.000\n<v Dr Smith>The scan is <i>clear</i>.</v>')).toEqual({
      text: 'Dr Smith: The scan is clear.',
      source: 'transcript',
    });
    expect(convertTextFile('call.srt', '1\r\n00:00:00,000 --> 00:00:02,000\r\nHello.\r\n').text).toBe('Hello.');
    expect(convertTextFile('numbers.srt', '1\n00:00:00,000 --> 00:00:02,000\n2027\n\n2\n00:00:03,000 --> 00:00:04,000\n42').text)
      .toBe('2027\n42');
  });
});

describe('hostile text', () => {
  it('reads long lines of markup quickly', () => {
    const started = Date.now();
    for (const mark of ['[', '-', '`a ', '** ', '|', '<', '<v a']) {
      const line = `${mark.repeat(200_000)}x`;
      convertTextFile('a.md', line);
      convertTextFile('a.vtt', line);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('PDF files', () => {
  it('reads each page and marks where it ends', async () => {
    const { text, source } = await extractText(samplePdf([['Cholesterol was 62 mg/dL.', 'The next test is due'], ['Blood pressure was normal.']]));
    expect(source).toBe('pdf');
    expect(text.split('\f').map((page) => page.trim())).toEqual([
      'Cholesterol was 62 mg/dL.\nThe next test is due',
      'Blood pressure was normal.',
      '',
    ]);
  });

  it('limits text pages as they are extracted', async () => {
    await expect(extractText(samplePdf([['This page has enough text.']]), 4)).rejects.toBeInstanceOf(
      FileTooLargeError,
    );
  });

  it('reads scanned pages with OCR, and keeps the text of the others', async () => {
    const { text, source } = await extractText(await scannedPdf([['Certificate of insurance'], []]));
    expect(source).toBe('scan');
    expect(text).toContain('Certificate of insurance');
  }, 60_000);

  it('limits PDF output after OCR replaces scanned-page text', async () => {
    await expect(extractText(await scannedPdf([['Certificate of insurance']]), 10)).rejects.toBeInstanceOf(
      FileTooLargeError,
    );
  }, 60_000);

  it('refuses damaged, empty, oversized and protected files', async () => {
    await expect(extractText(Buffer.from('%PDF-1.7 broken'))).rejects.toThrow('That PDF could not be read');
    await expect(extractText(await scannedPdf([[]]))).rejects.toThrow('No text could be found in that file');
    await expect(extractText(samplePdf(Array(501).fill(['x'])))).rejects.toThrow('at most 500 pages');
    await expect(extractText(await scannedPdf(Array(31).fill([])))).rejects.toThrow('31 pages of that PDF have no text');
    await expect(extractText(protectedPdf())).rejects.toThrow('protected with a password');
  }, 60_000);

  it('rejoins lines split to fit the page', () => {
    expect(reflow('The repay-\nment is taken\nmonthly from\nHarbour Bank.\nTotal: 5\nNext')).toBe(
      'The repayment is taken monthly from Harbour Bank.\nTotal: 5\nNext',
    );
  });
});

/** The shortest PDF that says it is encrypted, with a password nobody gave. */
function protectedPdf(): Buffer {
  const zeros = '0'.repeat(64);
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\n` +
      `3 0 obj<</Filter/Standard/V 1/R 2/O<${zeros}>/U<${zeros}>/P -4>>endobj\n` +
      `trailer<</Root 1 0 R/Encrypt 3 0 R/ID[<00><00>]>>\n%%EOF`,
  );
}

describe('images', () => {
  it('reads a scan with OCR', async () => {
    const { text, source } = await extractText(sampleImage(['Tetanus booster given in 2021.']));
    expect(source).toBe('scan');
    expect(text).toContain('Tetanus booster given in 2021');
  }, 60_000);

  it('refuses an image that is damaged', async () => {
    const image = sampleImage(['x']).subarray(0, 60);
    await expect(extractText(image)).rejects.toBeInstanceOf(FileError);
  }, 60_000);
});

it('limits OCR output before returning it to the server thread', async () => {
  await expect(extractText(sampleImage(['A long line of words']), 4)).rejects.toBeInstanceOf(FileTooLargeError);
});

describe('Office files', () => {
  it('reads the paragraphs, tables and notes of a Word document', async () => {
    const document = sampleDocx(['Smith &amp; Sons &#8211; &#x41;&#x110000;&nope;', 'Second'], [['Premium', '240'], ['Excess', '100']]);
    expect(await extractText(document)).toEqual({
      text: 'Smith & Sons – A&#x110000;&nope;\nSecond\nPremium; 240\nExcess; 100',
      source: 'docx',
    });
    const withBreaks = sampleZip({
      'word/document.xml':
        '<w:document><w:p><w:instrText>HIDDEN</w:instrText><w:t>One</w:t><w:tab/><w:t>two</w:t><w:br/><w:t>three</w:t><w:t/></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:t>a</w:t><w:br/><w:t>b</w:t></w:p></w:tc></w:tr></w:tbl><!-- c --></w:document',
      'word/footnotes.xml': '<w:footnotes><w:p><w:t>A footnote.</w:t></w:p></w:footnotes>tail',
    });
    expect((await extractText(withBreaks)).text).toBe('One two\nthree\na b\nA footnote.');
  });

  it('reads only internally related headers and footers referenced by the document', async () => {
    const document = sampleZip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:t>Body</w:t></w:p><w:sectPr>' +
        "<w:headerReference r:id='header'/><w:footerReference r:id='footer'/>" +
        "<w:headerReference r:id='header'/>" +
        "<w:headerReference r:id='external'/><w:footerReference r:id='outside'/>" +
        "<w:headerReference r:id='wrong-type'/><w:headerReference r:id='malformed'/>" +
        "<w:headerReference r:id='backslash'/><w:headerReference r:id='query'/>" +
        "<w:headerReference r:id='encoded-backslash'/><w:headerReference r:id='nul'/>" +
        "<w:headerReference r:id='network-path'/><w:headerReference r:id='fragment'/>" +
        "<w:headerReference r:id='not-xml'/><w:headerReference r:id='no-type'/>" +
        "<w:headerReference r:id='no-target'/>" +
        '<w:headerReference/><w:footerReference r:id="missing"/>' +
        '</w:sectPr></w:body></w:document>',
      'word/_rels/document.xml.rels':
        '<Relationships>' +
        "<Relationship Id='header' Type='urn:office/header' Target='parts/header-cover.xml'/>" +
        "<Relationship Id='footer' Type='urn:office/footer' Target='/custom/appendix.xml'/>" +
        "<Relationship Id='external' Type='urn:office/header' Target='https://example.test/header.xml' TargetMode='External'/>" +
        "<Relationship Id='outside' Type='urn:office/footer' Target='../../../footer2.xml'/>" +
        "<Relationship Id='wrong-type' Type='urn:office/image' Target='word/header2.xml'/>" +
        "<Relationship Id='malformed' Type='urn:office/header' Target='header%ZZ.xml'/>" +
        "<Relationship Id='backslash' Type='urn:office/header' Target='bad\\path.xml'/>" +
        "<Relationship Id='query' Type='urn:office/header' Target='header.xml?download=1'/>" +
        "<Relationship Id='encoded-backslash' Type='urn:office/header' Target='%5Cfile.xml'/>" +
        "<Relationship Id='nul' Type='urn:office/header' Target='%00header.xml'/>" +
        "<Relationship Id='network-path' Type='urn:office/header' Target='//example.test/header.xml'/>" +
        "<Relationship Id='fragment' Type='urn:office/header' Target='#fragment'/>" +
        "<Relationship Id='not-xml' Type='urn:office/header' Target='parts/header.txt'/>" +
        "<Relationship Id='no-type' Target='parts/header-cover.xml'/>" +
        "<Relationship Id='no-target' Type='urn:office/header'/>" +
        "<Relationship Type='urn:office/header' Target='parts/header-cover.xml'/>" +
        "<Relationship Id='unreferenced' Type='urn:office/header' Target='word/header2.xml'/>" +
        '</Relationships>',
      'word/parts/header-cover.xml': '<w:hdr><w:p><w:t>Header</w:t></w:p></w:hdr>',
      'custom/appendix.xml': '<w:ftr><w:p><w:t>Footer</w:t></w:p></w:ftr>',
      'word/header2.xml': '<w:hdr><w:p><w:t>Unreferenced</w:t></w:p></w:hdr>',
      'footer2.xml': '<w:ftr><w:p><w:t>Outside</w:t></w:p></w:ftr>',
    });
    expect(await extractText(document)).toEqual({ text: 'Body\nHeader\nFooter', source: 'docx' });
  });

  it('reports an unreadable referenced Word part', async () => {
    const archive = Buffer.from(
      zipSync({
        'word/document.xml': strToU8('<w:document><w:headerReference r:id="header"/></w:document>'),
        'word/_rels/document.xml.rels': strToU8(
          '<Relationships><Relationship Id="header" Type="urn:office/header" Target="../custom/header.xml"/></Relationships>',
        ),
        'custom/header.xml': strToU8('<w:hdr><w:p><w:t>Header text</w:t></w:p></w:hdr>'),
      }),
    );
    const name = Buffer.from('custom/header.xml');
    const nameOffset = archive.indexOf(name);
    const headerOffset = nameOffset - 30;
    const extraLength = archive.readUInt16LE(headerOffset + 28);
    const compressedDataOffset = nameOffset + name.length + extraLength;
    archive[compressedDataOffset] = (archive[compressedDataOffset] ?? 0) | 0x06;

    await expect(extractText(archive)).rejects.toThrow('That file could not be read');
  });

  it('limits unpacked internally related Word parts', async () => {
    const document = Buffer.from(
      zipSync({
        'word/document.xml': strToU8('<w:document><w:headerReference r:id="large"/></w:document>'),
        'word/_rels/document.xml.rels': strToU8(
          '<Relationships><Relationship Id="large" Type="urn:office/header" Target="../custom/large.xml"/></Relationships>',
        ),
        'custom/large.xml': new Uint8Array(101 * 1024 * 1024),
      }),
    );
    await expect(extractText(document)).rejects.toThrow('too large once it is unpacked');
  }, 30_000);

  it('keeps Word table rows separate even when cells or rows are empty', async () => {
    const document = sampleDocx(
      ['Before'],
      [['Premium', '240'], ['', '100'], ['', ''], ['Excess', '', '200'], ['Only', '']],
    );
    expect((await extractText(document)).text).toBe('Before\nPremium; 240\n; 100\nExcess; ; 200\nOnly');
    const selfClosing = sampleZip({
      'word/document.xml': '<w:document><w:tbl/><w:tbl><w:tr><w:tc><w:p><w:t>First</w:t></w:p></w:tc></w:tr>' +
        '<w:tr/><w:tr><w:tc/><w:tc><w:p><w:t>Second</w:t></w:p></w:tc></w:tr></w:tbl></w:document>',
    });
    expect((await extractText(selfClosing)).text).toBe('First\n; Second');
  });

  it('keeps nested table rows separate from their surrounding row', async () => {
    const paragraph = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const document = sampleZip({
      'word/document.xml': '<w:document><w:tbl><w:tr><w:tc>' + paragraph('Outer before') +
        '<w:tbl><w:tr><w:tc>' + paragraph('Nested') + '</w:tc><w:tc>' + paragraph('value') +
        '</w:tc></w:tr></w:tbl>' + paragraph('Outer after') +
        '</w:tc><w:tc>' + paragraph('Other') + '</w:tc></w:tr></w:tbl></w:document>',
    });
    expect((await extractText(document)).text).toBe('Outer before\nNested; value\nOuter after; Other');
  });

  it('handles many Word table rows without trimming accumulated text', async () => {
    const rows = Array.from({ length: 4000 }, (_, index) => [`Label ${index}`, `Value ${index}`]);
    const document = sampleDocx([], rows);
    const trimEnd = String.prototype.trimEnd;
    let longestTrim = 0;
    const spy = vi.spyOn(String.prototype, 'trimEnd').mockImplementation(function (this: string) {
      longestTrim = Math.max(longestTrim, this.length);
      return trimEnd.call(this);
    });
    try {
      const { text } = await extractText(document);
      expect(text.split('\n')).toEqual(rows.map((row) => row.join('; ')));
      expect(longestTrim).toBeLessThan(100);
    } finally {
      spy.mockRestore();
    }
  });

  it('reads slides in order, then their notes', async () => {
    const slide = (text: string): string => `<p:sld><a:p><a:t>${text}</a:t></a:p></p:sld>`;
    expect(
      await extractText(
        sampleZip({
          'ppt/slides/slide10.xml': slide('Last'),
          'ppt/slides/slide2.xml': slide('First'),
          'ppt/notesSlides/notesSlide1.xml': slide('Say hello'),
        }),
      ),
    ).toEqual({ text: 'Slide 1\nFirst\nSlide 2\nLast\nSay hello', source: 'pptx' });
  });

  it('keeps empty slide headings while bounding following slide text', async () => {
    const presentation = sampleZip({
      'ppt/slides/slide1.xml': '<p:sld/>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:t>Following slide</a:t></a:p></p:sld>',
    });
    await expect(extractText(presentation, Buffer.byteLength('Slide 1\n\nSlide 2\nFollowing slide'))).resolves.toMatchObject({
      text: 'Slide 1\n\nSlide 2\nFollowing slide',
    });
  });

  it('reads presentation slides in slide-list relationship order', async () => {
    const slide = (text: string): string => `<p:sld><a:p><a:t>${text}</a:t></a:p></p:sld>`;
    expect(
      await extractText(
        sampleZip({
          'ppt/presentation.xml':
            '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/><p:sldId r:id="rId2"/></p:sldIdLst></p:presentation>',
          'ppt/_rels/presentation.xml.rels':
            '<Relationships>' +
            '<Relationship Id="master" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
            '<Relationship Id="theme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide10.xml"/>' +
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
            '</Relationships>',
          'ppt/slides/slide10.xml': slide('First in presentation'),
          'ppt/slides/slide2.xml': slide('Second in presentation'),
        }),
      ),
    ).toEqual({ text: 'Slide 1\nFirst in presentation\nSlide 2\nSecond in presentation', source: 'pptx' });
  });

  it('reads slide filenames that do not contain numbers when relationships name them', async () => {
    const slide = (text: string): string => `<p:sld><a:p><a:t>${text}</a:t></a:p></p:sld>`;
    expect(
      await extractText(
        sampleZip({
          'ppt/presentation.xml':
            '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>',
          'ppt/_rels/presentation.xml.rels':
            '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/title.xml"/></Relationships>',
          'ppt/slides/title.xml': slide('Arbitrary name'),
        }),
      ),
    ).toEqual({ text: 'Slide 1\nArbitrary name', source: 'pptx' });
  });

  it('rejects malformed or partially resolved presentation metadata instead of guessing slide order', async () => {
    const slide = (text: string): string => `<p:sld><a:p><a:t>${text}</a:t></a:p></p:sld>`;
    const malformed = sampleZip({
      'ppt/presentation.xml':
        '<p:presentation><p:sldIdLst><p:sldId r:id="bad"/><p:sldId r:id="outside"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels':
        '<Relationships>' +
        '<Relationship Id="bad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slide10.xml"/>' +
        '<Relationship Id="outside" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/outside.xml" TargetMode="External"/>' +
        '</Relationships>',
      'ppt/slides/slide10.xml': slide('Last'),
      'ppt/slides/slide2.xml': slide('First'),
    });
    await expect(extractText(malformed)).rejects.toThrow('That presentation could not be read');

    for (const target of ['slides\\bad.xml', 'slides/bad.xml?query']) {
      await expect(
        extractText(sampleZip({
          'ppt/presentation.xml':
            '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>',
          'ppt/_rels/presentation.xml.rels':
            '<Relationships>' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/only.xml"/>' +
            `<Relationship Id="bad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="${target}"/>` +
            '</Relationships>',
          'ppt/slides/only.xml': slide('Only'),
        })),
      ).rejects.toThrow('That presentation could not be read');
    }

    await expect(
      extractText(sampleZip({
        'ppt/presentation.xml':
          '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/><p:sldId r:id="missing"/></p:sldIdLst></p:presentation>',
        'ppt/_rels/presentation.xml.rels':
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/only.xml"/></Relationships>',
        'ppt/slides/only.xml': slide('Only'),
      })),
    ).rejects.toThrow('That presentation could not be read');

    await expect(
      extractText(sampleZip({
        'ppt/presentation.xml':
          '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>',
        'ppt/slides/only.xml': slide('Unlisted relationship file'),
      })),
    ).rejects.toThrow('That presentation could not be read');
  });

  it('rejects invalid slide relationship targets and duplicate relationship IDs', async () => {
    const type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';
    const valid = `<Relationship Id="slide" Type="${type}" Target="slides/one.xml"/>`;
    const badRelationships = [
      `<Relationship Type="${type}" Target="slides/one.xml"/>`,
      `<Relationship Id="bad" Type="${type}"/>`,
      valid,
      ...['bad%ZZ.xml', '#fragment', '%5Cbad.xml', 'bad%3Fquery.xml', '%00bad.xml', '%2F%2Fhost/file.xml', '/..', '/../../bad.xml'].map(
        (target) => `<Relationship Id="bad" Type="${type}" Target="${target}"/>`,
      ),
    ];
    for (const bad of badRelationships) {
      await expect(extractText(sampleZip({
        'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
        'ppt/_rels/presentation.xml.rels': `<Relationships>${valid}${bad}</Relationships>`,
        'ppt/slides/one.xml': '<p:sld><a:p><a:t>One</a:t></a:p></p:sld>',
      }))).rejects.toThrow('That presentation could not be read');
    }
  });

  it('rejects missing or duplicated slide references and missing slide parts', async () => {
    const type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';
    const relationship = `<Relationship Id="slide" Type="${type}" Target="slides/one.xml"/>`;
    const slides = {
      'ppt/slides/one.xml': '<p:sld><a:p><a:t>One</a:t></a:p></p:sld>',
    };
    for (const list of ['', '<p:sldId/>', '<p:sldId r:id="slide"/><p:sldId r:id="slide"/>']) {
      await expect(extractText(sampleZip({
        'ppt/presentation.xml': `<p:presentation><p:sldIdLst>${list}</p:sldIdLst></p:presentation>`,
        'ppt/_rels/presentation.xml.rels': `<Relationships>${relationship}</Relationships>`,
        ...slides,
      }))).rejects.toThrow('That presentation could not be read');
    }
    await expect(extractText(sampleZip({
      'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels': `<Relationships>${relationship}</Relationships>`,
    }))).rejects.toThrow('That presentation could not be read');
    await expect(extractText(sampleZip({
      'ppt/_rels/presentation.xml.rels': `<Relationships>${relationship}</Relationships>`,
      ...slides,
    }))).rejects.toThrow('That presentation could not be read');
  });

  it('accepts explicitly closed slide references and relationship elements', async () => {
    const presentation = sampleZip({
      'ppt/presentation.xml':
        '<p:presentation><p:sldIdLst><p:sldId r:id="slide"></p:sldId></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels':
        '<Relationships><Relationship/><Relationship Id="slide" Type="urn:office/slide" Target="slides/one.xml"></Relationship></Relationships>',
      'ppt/slides/one.xml': '<p:sld><a:p><a:t>One</a:t></a:p></p:sld>',
    });
    expect(await extractText(presentation)).toEqual({ text: 'Slide 1\nOne', source: 'pptx' });
  });

  it('reads the sheets of a workbook with names, dates and shared strings', async () => {
    const workbook = (date1904: string): Buffer =>
      sampleZip({
        'xl/workbook.xml': `<workbook><workbookPr ${date1904}/><sheets><sheet name="Policies" r:id="rId1"/><sheet/></sheets></workbook>`,
        'xl/_rels/workbook.xml.rels':
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship/></Relationships>',
        'xl/styles.xml':
          '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm"/><numFmt numFmtId="165" formatCode="0.0&quot;d&quot;"/><numFmt/></numFmts>' +
          '<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"></xf><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="46"/></cellXfs></styleSheet>',
        'xl/sharedStrings.xml': '<sst>\n<si><t>Policy</t></si><si><r><t>Ho</t></r><r><t>me</t></r></si><si/></sst>',
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData>\n<row><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Ends</t></is></c><c r="C1" t="str"><v>Paid</v></c><c r="D1" t="str"><v>Late</v></c><c r="AA1" t="str"><v>Far</v></c></row>' +
          '<row><c r="A2" t="s"><v>1</v></c><c r="B2" s="1"><v>45658</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" t="b"><v>0</v></c></row>' +
          '<row><c r="A3" t="s"><v>99</v></c><c r="B3" s="2"><v>45658.5</v></c><c r="C3" s="3"><v>7</v></c><c r="D3" s="4"><v>1e300</v></c><c s="1"><v></v></c></row>' +
          '</sheetData></worksheet>',
        'xl/worksheets/sheet2.xml': '<worksheet><row><c t="str"><v>Alone</v></c></row></worksheet>',
        'xl/worksheets/sheet3.xml': '<worksheet/>',
      });
    const { text, source } = await extractText(workbook(''));
    expect(source).toBe('xlsx');
    expect(text).toBe(
      'Sheet Policies\nPolicy; Ends; Paid; Late; [column 27] Far\nHome; 2025-01-01; yes; no\n' +
        '[column 2] 2025-01-01 12:00; 7; 1e+300\nSheet 2\nAlone',
    );
    expect((await extractText(workbook('date1904="1"'))).text).toContain('2029-01-02');
    expect((await extractText(workbook("date1904='true'"))).text).toContain('2029-01-02');
  });

  it('reads single-quoted worksheet attributes and renders time and duration styles without dates', async () => {
    const workbook = sampleZip({
      'xl/workbook.xml': '<workbook><workbookPr date1904="1"/><sheets><sheet name="Times" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/styles.xml':
        '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="20"/><xf numFmtId="46"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      'xl/sharedStrings.xml': '<sst><si><t>Start</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        "<worksheet><sheetData><row><c r='A1' t='s'><v>0</v></c></row>" +
        "<row><c r='A2' s='1'><v>0.5</v></c><c r='C2' s='2'><v>1.5</v></c></row>" +
        "<row><c r='A3' s='3'><v>45658</v></c></row></sheetData></worksheet>",
    });
    expect((await extractText(workbook)).text).toBe(
      'Sheet Times\nStart\n12:00; [column 3] 36:00:00\n2029-01-02',
    );
  });

  it('keeps an ambiguous all-text first worksheet row as data', async () => {
    const workbook = sampleZip({
      'xl/sharedStrings.xml': '<sst><si><t>Alice</t></si><si><t>approved</t></si><si><t>Bob</t></si><si><t>denied</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>' +
        '<row><c t="s"><v>2</v></c><c t="s"><v>3</v></c></row></sheetData></worksheet>',
    });
    expect((await extractText(workbook)).text).toBe('Sheet 1\nAlice; approved\nBob; denied');
  });

  it('renders custom times and elapsed durations without inventing dates', async () => {
    const workbook = sampleZip({
      'xl/styles.xml':
        '<styleSheet><numFmts>' +
        '<numFmt numFmtId="164" formatCode="h:mm"/>' +
        '<numFmt numFmtId="165" formatCode="[h]:mm:ss"/>' +
        '<numFmt numFmtId="166" formatCode="mm:ss"/>' +
        '<numFmt numFmtId="167" formatCode="[m]:ss"/>' +
        '<numFmt numFmtId="168" formatCode="yyyy"/>' +
        '<numFmt numFmtId="169" formatCode="h"/>' +
        '</numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/>' +
        '<xf numFmtId="166"/><xf numFmtId="167"/><xf numFmtId="47"/><xf numFmtId="168"/>' +
        '<xf numFmtId="169"/>' +
        '</cellXfs></styleSheet>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row>' +
        '<c s="1"><v>0.5</v></c><c s="2"><v>1.5</v></c><c s="3"><v>0.500694444</v></c>' +
        '<c s="4"><v>1.5</v></c><c s="5"><v>0.500694444</v></c><c><v>42</v></c>' +
        '<c s="6"><v>1e300</v></c><c s="1"><v>Infinity</v></c><c s="7"><v>-0.5</v></c>' +
        '</row></sheetData></worksheet>',
    });
    expect((await extractText(workbook)).text).toBe(
      'Sheet 1\n12:00; 36:00:00; 01:00; 2160:00; 0100.0; 42; 1e+300; Infinity; -12',
    );
  });

  it('reads a workbook that has nothing but a sheet', async () => {
    const sheet = '<worksheet><row><c r="A1"><v>12</v></c></row></worksheet>';
    expect((await extractText(sampleZip({ 'xl/worksheets/sheet1.xml': sheet }))).text).toBe('Sheet 1\n12');
  });

  it('limits XLSX output cumulatively across sheets', async () => {
    const workbook = sampleZip({
      'xl/worksheets/sheet1.xml': '<worksheet><row><c><v>123456</v></c></row></worksheet>',
      'xl/worksheets/sheet2.xml': '<worksheet><row><c><v>654321</v></c></row></worksheet>',
    });
    await expect(extractText(workbook, 20)).rejects.toBeInstanceOf(FileTooLargeError);
  });

  it('stops normalising repeated shared strings in XLSX headers and body rows at the budget', async () => {
    const shared = 'long shared value '.repeat(1000);
    const sharedCell = '<c t="s"><v>0</v></c>';
    const sheets = [
      `<row><c><v>1</v></c></row>${`<row>${sharedCell}</row>`.repeat(2000)}`,
      `<row>${sharedCell.repeat(2000)}</row><row><c><v>x</v></c></row>`,
    ];
    const replace = String.prototype.replace;
    let normalisations = 0;
    const spy = vi.spyOn(String.prototype, 'replace').mockImplementation(function (this: string, ...args) {
      if (String(this) === shared && String(args[0]) === String(/\s+/g)) normalisations += 1;
      return replace.apply(this, args);
    });
    try {
      for (const sheet of sheets) {
        normalisations = 0;
        const workbook = sampleZip({
          'xl/sharedStrings.xml': `<sst><si><t>${shared}</t></si></sst>`,
          'xl/worksheets/sheet1.xml': `<worksheet>${sheet}</worksheet>`,
        });
        await expect(extractText(workbook, 64)).rejects.toBeInstanceOf(FileTooLargeError);
        expect(normalisations).toBe(1);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('places a cell with an invalid reference in the first column', async () => {
    const sheet = '<worksheet><row><c r="1"><v>12</v></c></row></worksheet>';
    expect((await extractText(sampleZip({ 'xl/worksheets/sheet1.xml': sheet }))).text).toBe('Sheet 1\n12');
  });

  it('refuses other archives, damaged ones and ones that unpack to too much', async () => {
    await expect(extractText(sampleZip({ 'a.txt': 'x' }))).rejects.toThrow('not a Word, PowerPoint or Excel file');
    await expect(extractText(sampleDocx(['x']).subarray(0, 40))).rejects.toThrow('That file could not be read');
    const bomb = Buffer.from(zipSync({ 'word/document.xml': new Uint8Array(101 * 1024 * 1024) }));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    await expect(extractText(bomb)).rejects.toThrow('too large once it is unpacked');
  }, 30_000);

  it('says what to do with older Office files', async () => {
    await expect(extractText(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))).rejects.toThrow('Save the file as .docx');
  });
});

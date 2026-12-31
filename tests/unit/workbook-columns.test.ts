import { describe, expect, it } from 'vitest';
import { extractText } from '../../server/src/lib/extract.js';
import { convertTextFile } from '../../server/src/lib/formats.js';
import { sampleZip } from '../sample-files.js';

describe('unlabelled table column identities', () => {
  it('marks missing CSV columns without expanding blank cells', () => {
    expect(convertTextFile('figures.csv', '2024,,10\n2025,,30\n,,42').text).toBe(
      '2024; [column 3] 10\n2025; [column 3] 30\n[column 3] 42',
    );
  });

  it('marks an unlabelled extra CSV column after labelled cells and a gap', () => {
    expect(convertTextFile('people.csv', 'Name,Other\nAda,,extra').text).toBe(
      'Name; Other\nAda; [column 3] extra',
    );
  });

  it('marks sparse XLSX columns consistently across rows', async () => {
    const workbook = sampleZip({
      'xl/worksheets/sheet1.xml':
        '<worksheet><row><c r="C1"><v>2024</v></c></row>' +
        '<row><c r="A2"><v>2025</v></c><c r="C2"><v>30</v></c></row>' +
        '<row><c r="C3"><v>42</v></c></row></worksheet>',
    });

    expect(await extractText(workbook)).toEqual({
      text: 'Sheet 1\n[column 3] 2024\n2025; [column 3] 30\n[column 3] 42',
      source: 'xlsx',
    });
  });
});

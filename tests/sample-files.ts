import { PDFDocument, createCanvas, loadImage } from '@napi-rs/canvas';
import { strToU8, zipSync } from 'fflate';

/** Real PDF, Office and image files, made on the spot so that no binary fixtures are committed. */

/** A PDF with one page of text for each entry, a line for each array element. */
export function samplePdf(pages: string[][]): Buffer {
  const pdf = new PDFDocument();
  for (const lines of pages) {
    const context = pdf.beginPage(595, 842);
    context.font = '14px sans-serif';
    lines.forEach((line, index) => context.fillText(line, 50, 80 + index * 24));
    pdf.endPage();
  }
  return pdf.close();
}

/** A picture of text, as a scanner or a phone camera makes. */
export function sampleImage(lines: string[], type: 'image/png' | 'image/jpeg' = 'image/png'): Buffer {
  const canvas = createCanvas(1240, 140 + lines.length * 70);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#111111';
  context.font = '36px sans-serif';
  lines.forEach((line, index) => context.fillText(line, 80, 110 + index * 70));
  return type === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg');
}

/** A PDF whose pages are only pictures of text; an entry with no lines is a blank page. */
export async function scannedPdf(pages: string[][]): Promise<Buffer> {
  const pdf = new PDFDocument();
  for (const lines of pages) {
    const context = pdf.beginPage(595, 842);
    if (lines.length > 0) {
      const image = await loadImage(sampleImage(lines));
      context.drawImage(image, 20, 40, 555, (555 * image.height) / image.width);
    }
    pdf.endPage();
  }
  return pdf.close();
}

export function sampleZip(files: Record<string, string>): Buffer {
  return Buffer.from(
    zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]))),
  );
}

/** A Word document with these paragraphs, then an optional table. */
export function sampleDocx(paragraphs: string[], table: string[][] = []): Buffer {
  const paragraph = (text: string): string => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  const rows = table
    .map((row) => `<w:tr>${row.map((cell) => `<w:tc>${paragraph(cell)}</w:tc>`).join('')}</w:tr>`)
    .join('');
  return sampleZip({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${paragraphs.map(paragraph).join('')}${rows ? `<w:tbl>${rows}</w:tbl>` : ''}</w:body></w:document>`,
  });
}

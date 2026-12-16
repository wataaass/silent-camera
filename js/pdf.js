// 写真を端末内でJPEGに整え、画像だけを含むPDFにまとめる。
const MAX_EDGE = 2400;
const PAGE_DPI = 200;

export async function preparePdfImage(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    if (jpeg?.type !== 'image/jpeg') throw new Error('PDF 用の画像を準備できませんでした');
    return { width, height, jpeg };
  } finally {
    bitmap.close?.();
    canvas.width = canvas.height = 0;
  }
}

export function buildImagePdf(pages) {
  if (!pages.length) throw new Error('PDF にする写真がありません');

  // PDFの構造はASCIIのみ。JPEGはBlobのままつなぎ、全体を読み直さずに位置を記録する。
  const header = new Uint8Array([37, 0xe2, 0xe3, 0xcf, 0xd3, 10]);
  const signature = '%PDF-1.4\n';
  const parts = [signature, header];
  let position = signature.length + header.byteLength;
  const offsets = [0];
  const append = (part) => {
    parts.push(part);
    position += typeof part === 'string' ? part.length : part.size;
  };
  const start = (id) => {
    offsets[id] = position;
    append(id + ' 0 obj\n');
  };
  const end = () => append('endobj\n');
  const stream = (dictionary, data) => {
    append('<< ' + dictionary + ' /Length ' + (typeof data === 'string' ? data.length : data.size) + ' >>\nstream\n');
    append(data);
    append('\nendstream\n');
  };

  start(1);
  append('<< /Type /Catalog /Pages 2 0 R >>\n');
  end();
  start(2);
  append('<< /Type /Pages /Count ' + pages.length + ' /Kids [ ' + pages.map((_, i) => (4 + i * 3) + ' 0 R').join(' ') + ' ] >>\n');
  end();
  start(3);
  append('<< /Title (QuietCam) /Creator (QuietCam) /Producer (QuietCam) >>\n');
  end();

  for (const [index, { jpeg, width, height }] of pages.entries()) {
    const page = 4 + index * 3;
    const image = page + 1;
    const drawing = page + 2;
    const w = Number((width * 72 / PAGE_DPI).toFixed(3));
    const h = Number((height * 72 / PAGE_DPI).toFixed(3));
    start(page);
    append('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + w + ' ' + h + '] /Resources << /XObject << /Im0 ' + image + ' 0 R >> >> /Contents ' + drawing + ' 0 R >>\n');
    end();
    start(image);
    stream('/Type /XObject /Subtype /Image /Width ' + width + ' /Height ' + height + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpeg);
    end();
    start(drawing);
    stream('', 'q\n' + w + ' 0 0 ' + h + ' 0 0 cm\n/Im0 Do\nQ\n');
    end();
  }

  const xref = position;
  append('xref\n0 ' + offsets.length + '\n0000000000 65535 f \n');
  for (const offset of offsets.slice(1)) append(String(offset).padStart(10, '0') + ' 00000 n \n');
  append('trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R /Info 3 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
  return new Blob(parts, { type: 'application/pdf' });
}

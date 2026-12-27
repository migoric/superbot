import QRCode from 'qrcode';

/** 把任意 URL 编码成二维码矩阵（每行 '0'/'1' 字符串，前端直接渲染格子） */
export function qrMatrixForUrl(url: string): string[] {
  const qr = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const rows: string[] = [];
  for (let r = 0; r < size; r++) {
    let line = '';
    for (let c = 0; c < size; c++) line += qr.modules.data[r * size + c] ? '1' : '0';
    rows.push(line);
  }
  return rows;
}

/**
 * Lazy-loads the `qrcode` library on demand so QR generation code is never
 * bundled into the initial WebApp entry chunk.
 */
export async function generateQrDataUrl(
  text: string,
  options?: {
    width?: number;
    margin?: number;
    errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H';
    color?: { dark?: string; light?: string };
  }
): Promise<string> {
  const { default: QRCode } = await import('qrcode');
  return QRCode.toDataURL(text, options);
}

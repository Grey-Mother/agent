// The images of a ticket, as forge holds them: a base64 data URL in an artifact's content.
// NOTE: the three formats forge takes, each with how its file starts
interface ImageFormat {
  extension: string;
  hasSignature(bytes: Buffer): boolean;
}

export const PNG_SIGNATURE: Buffer = Buffer.from('89504e470d0a1a0a', 'hex');
const JPEG_SIGNATURE: Buffer = Buffer.from('ffd8ff', 'hex');
const PNG_PREFIX: string = 'data:image/png;base64,';
const DATA_URL: RegExp = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const BASE64_GROUP: number = 4;

function startsWith(bytes: Buffer, signature: Buffer): boolean {
  const start: Buffer = bytes.subarray(0, signature.length);
  const same: boolean = start.equals(signature);

  return same;
}

export function isPng(bytes: Buffer): boolean {
  const png: boolean = startsWith(bytes, PNG_SIGNATURE);

  return png;
}

function isJpeg(bytes: Buffer): boolean {
  const jpeg: boolean = startsWith(bytes, JPEG_SIGNATURE);

  return jpeg;
}

function isWebp(bytes: Buffer): boolean {
  const webp: boolean = bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';

  return webp;
}

const FORMATS: readonly ImageFormat[] = [
  { extension: 'png', hasSignature: isPng },
  { extension: 'jpg', hasSignature: isJpeg },
  { extension: 'webp', hasSignature: isWebp },
];

function isWholeBase64(text: string): boolean {
  const whole: boolean = text.length % BASE64_GROUP === 0;

  return whole;
}

/** The extension of an image's file, from its first bytes; undefined for bytes that are no image forge takes. */
export function imageExtensionOf(bytes: Buffer): string | undefined {
  const extension: string | undefined = FORMATS.find((format) => format.hasSignature(bytes))?.extension;

  return extension;
}

/** A PNG as an artifact's content. */
export function toDataUrl(png: Buffer): string {
  const url: string = `${PNG_PREFIX}${png.toString('base64')}`;

  return url;
}

/** The bytes of an artifact's content; undefined when it is not a base64 data URL of an image. */
export function fromDataUrl(content: string): Buffer | undefined {
  const base64: string = DATA_URL.exec(content)?.[1] ?? '';
  const bytes: Buffer | undefined = base64 && isWholeBase64(base64) ? Buffer.from(base64, 'base64') : undefined;

  return bytes;
}

// Shared barcode helpers for LIB-<isbn>-<seq> copy codes.
// Label printers may pad the sequence differently than the DB
// (e.g. LIB-<isbn>-0001 vs LIB-<isbn>-001), so lookups must tolerate both forms.
// Some labels also omit the LIB prefix entirely (glued <isbn><seq> digits).

import { convertIsbnFormat } from './isbn';

/** Chuẩn hóa mã vạch bản sao về định dạng chuẩn LIB-<isbn>-<3 chữ số thứ tự>, giữ nguyên nếu không khớp mẫu. */
export function normalizeCopySeq(barcode: string): string {
  const match = barcode.trim().match(/^LIB[\s-]*(\d{10,13})[\s-]*0*(\d+)$/i);
  if (!match) return barcode;
  return `LIB-${match[1]}-${match[2].padStart(3, '0')}`;
}

// Scanners may prefix/suffix invisible control characters (GS1 FNC1, NUL, CR/LF).
// A NUL byte in a lookup string makes PostgreSQL reject the query (UTF8 byte sequence
// error -> HTTP 500), and a control-character prefix defeats every format match, so
// strip them before any comparison or query.
/** Loại bỏ các ký tự điều khiển ẩn (như NUL, CR/LF, FNC1) và khoảng trắng thừa ở hai đầu chuỗi mã vạch. */
export function sanitizeBarcode(input: string): string {
  return input.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

// Suggest the closest existing copy barcodes when a scanned copy code is missing.
// Copy sequences are not guaranteed contiguous (deleted/disposed copies leave
// gaps), so instead of asserting a 001..N range, rank by sequence distance.
/** Gợi ý tối đa N mã vạch bản sao có số thứ tự gần nhất với mã vừa quét khi không tìm thấy bản sao khớp. */
export function nearestCopyBarcodes(scannedBarcode: string, existingBarcodes: string[], max = 3): string[] {
  const scannedSeq = extractCopySeq(scannedBarcode);
  if (scannedSeq === null) return [];
  return existingBarcodes
    .map((barcode) => ({ barcode, seq: extractCopySeq(barcode) }))
    .filter((entry): entry is { barcode: string; seq: number } => entry.seq !== null)
    .sort((a, b) => Math.abs(a.seq - scannedSeq) - Math.abs(b.seq - scannedSeq))
    .slice(0, Math.max(0, max))
    .map((entry) => entry.barcode);
}

/** Tách phần số thứ tự ở cuối mã vạch bản sao, trả về null nếu không tìm thấy chữ số hợp lệ. */
function extractCopySeq(barcode: string): number | null {
  const match = barcode.replace(/[\s-]/g, '').match(/(\d+)$/);
  if (!match) return null;
  const seq = Number(match[1]);
  return Number.isFinite(seq) ? seq : null;
}

// <isbn><seq> glued without the LIB prefix: 9780140328721001 -> LIB-9780140328721-001.
// Splits at the ISBN-13 boundary (14-17 digits) or the ISBN-10 boundary (11-13 digits),
// and tries the checksum-converted ISBN form as well.
/** Sinh các mã vạch ứng viên từ chuỗi số dính liền <isbn><seq> không có tiền tố LIB, thử cả ISBN-10 và ISBN-13. */
function gluedBarcodeCandidates(raw: string): string[] {
  const digits = raw.replace(/[\s-]/g, '');
  if (!/^\d+$/.test(digits)) return [];
  const splits: Array<[string, string]> = [];
  if (digits.length >= 14 && digits.length <= 17) splits.push([digits.slice(0, 13), digits.slice(13)]);
  if (digits.length >= 11 && digits.length <= 13) splits.push([digits.slice(0, 10), digits.slice(10)]);
  const candidates: string[] = [];
  for (const [base, seq] of splits) {
    for (const isbn of [base, convertIsbnFormat(base)]) {
      if (isbn) candidates.push(normalizeCopySeq(`LIB-${isbn}-${seq}`));
    }
  }
  return candidates;
}

// LIB-<isbn>-<seq> with ISBN-10 <-> ISBN-13 conversion:
// LIB-9780140328721-001 (ISBN-13) <-> LIB-0140328726-001 (ISBN-10).
/** Sinh mã vạch ứng viên với định dạng ISBN còn lại (ISBN-10 hoặc ISBN-13) từ mã vạch dạng LIB-<isbn>-<seq>. */
function libBarcodeIsbnCandidates(raw: string): string[] {
  const match = raw.match(/^LIB[\s-]*(\d{10,13})[\s-]*(\d+)$/i);
  if (!match) return [];
  const altIsbn = convertIsbnFormat(match[1]);
  if (!altIsbn) return [];
  return [normalizeCopySeq(`LIB-${altIsbn}-${match[2]}`)];
}

/** Tìm bản sao sách theo mã vạch bằng cách thử lần lượt mã gốc, mã chuẩn hóa 3 chữ số, mã chuyển đổi ISBN và mã dính liền. */
export async function findCopyByBarcode<T>(repo: { getCopyByBarcode(barcode: string): Promise<T | null> }, barcode: string): Promise<T | null> {
  const raw = sanitizeBarcode(barcode);
  const exact = await repo.getCopyByBarcode(raw);
  if (exact) return exact;
  const normalized = normalizeCopySeq(raw);
  if (normalized !== raw) {
    const hit = await repo.getCopyByBarcode(normalized);
    if (hit) return hit;
  }
  for (const candidate of libBarcodeIsbnCandidates(raw)) {
    const hit = await repo.getCopyByBarcode(candidate);
    if (hit) return hit;
  }
  for (const candidate of gluedBarcodeCandidates(raw)) {
    const hit = await repo.getCopyByBarcode(candidate);
    if (hit) return hit;
  }
  return null;
}

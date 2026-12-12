import ExcelJS from 'exceljs';
import { z } from 'zod';
import { HttpError } from '../../../../shared/error-handler';

/** Chuẩn hóa giá trị ô dữ liệu từ Excel thành chuỗi đã cắt khoảng trắng hai đầu, trả về chuỗi rỗng nếu null hoặc undefined. */
export function normalizeRowValue(value: unknown) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/** Đọc và chuẩn hóa mã ISBN từ ô Excel bằng cách xóa khoảng trắng và phần thập phân `.0` thừa do Excel tự định dạng số. */
export function normalizeIsbnCell(cell: ExcelJS.Cell) {
  const raw = cell.text || normalizeRowValue(cell.value);
  return raw
    .trim()
    .replace(/\s+/g, '')
    .replace(/\.0+$/, '');
}

export interface ParsedBookRow {
  isbn: string;
  quantity: number;
  price: number | null;
  title: string | null;
  author: string | null;
  publisher: string | null;
  publishedDate: string | null;
  categories: string | null;
  pageCount: number | null;
  shelfLocation: string | null;
  description: string | null;
  coverUrl: string | null;
  subtitle: string | null;
  line: number;
}

/** Đọc buffer file Excel nhập sách, ánh xạ các cột tiêu đề (ISBN, số lượng, đơn giá, thông tin sách) và trả về danh sách các dòng hợp lệ. */
export function parseExcelRows(buffer: Buffer): Promise<ParsedBookRow[]> {
  return new Promise(async (resolve, reject) => {
    try {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(buffer as any);
      const ws = workbook.worksheets[0];
      if (!ws || ws.rowCount < 2) throw new HttpError(400, 'File Excel trong hoac khong co du lieu');
      const headerRow = ws.getRow(1);
      const headers: string[] = [];
      headerRow.eachCell((cell, col) => { headers[col] = normalizeRowValue(cell.value).toUpperCase(); });

      const isbnCol = headers.findIndex((h) => !!h && h.includes('ISBN'));
      const qtyCol = headers.findIndex((h) => !!h && (h.includes('QUANTITY') || h.includes('QTY') || h.includes('SO LUONG') || h.includes('SỐ LƯỢNG') || h === 'SL'));
      const priceCol = headers.findIndex((h) => !!h && (
        h.includes('PRICE') || h.includes('GIA') || h.includes('GIÁ') || h.includes('DON GIA') || h.includes('ĐƠN GIÁ') || h.includes('COST')
      ));
      const titleCol = headers.findIndex((h) => !!h && (
        h.includes('TITLE') || h.includes('TEN SACH') || h.includes('TÊN SÁCH') || h.includes('TIEU DE') || h.includes('TIÊU ĐỀ') || h === 'NAME' || h === 'TEN' || h === 'TÊN'
      ));
      const authorCol = headers.findIndex((h) => !!h && (h.includes('AUTHOR') || h.includes('TAC GIA') || h.includes('TÁC GIẢ')));
      const publisherCol = headers.findIndex((h) => !!h && (
        h.includes('PUBLISHER') || h.includes('NXB') || h.includes('NHA XUAT BAN') || h.includes('NHÀ XUẤT BẢN')
      ));
      const pubDateCol = headers.findIndex((h) => !!h && (
        h.includes('PUBLISHED') || h.includes('YEAR') || h.includes('NAM XUAT BAN') || h.includes('NĂM XUẤT BẢN') || h.includes('NAM XB') || h.includes('NĂM XB')
      ));
      const catCol = headers.findIndex((h) => !!h && (
        h.includes('CATEGOR') || h.includes('THE LOAI') || h.includes('THỂ LOẠI') || h.includes('GENRE')
      ));
      const pageCol = headers.findIndex((h) => !!h && (
        h.includes('PAGE') || h.includes('SO TRANG') || h.includes('SỐ TRANG')
      ));
      const shelfCol = headers.findIndex((h) => !!h && (
        h.includes('SHELF') || h.includes('VI TRI') || h.includes('VỊ TRÍ') || h.includes('KE') || h.includes('KỆ')
      ));
      const descCol = headers.findIndex((h) => !!h && (
        h.includes('DESC') || h.includes('MO TA') || h.includes('MÔ TẢ') || h.includes('SUMMARY')
      ));
      const coverCol = headers.findIndex((h) => !!h && (
        h.includes('COVER') || h.includes('ANH BIA') || h.includes('ẢNH BÌA') || h.includes('IMAGE')
      ));
      const subCol = headers.findIndex((h) => !!h && (
        h.includes('SUBTITLE') || h.includes('PHU DE') || h.includes('PHỤ ĐỀ')
      ));

      if (isbnCol < 1) throw new HttpError(400, "File phai co cot 'ISBN'");

      const rows: ParsedBookRow[] = [];
      for (let line = 2; line <= ws.rowCount; line += 1) {
        const row = ws.getRow(line);
        const isbn = normalizeIsbnCell(row.getCell(isbnCol));
        if (!isbn || isbn === 'None') continue;

        let quantity = 1;
        if (qtyCol >= 1) {
          const rawQty = normalizeRowValue(row.getCell(qtyCol).value);
          quantity = Math.max(1, Number.isFinite(Number(rawQty)) ? Math.trunc(Number(rawQty)) : 1);
        }

        let price: number | null = null;
        if (priceCol >= 1) {
          const rawPrice = normalizeRowValue(row.getCell(priceCol).value).replace(/[^\d.-]/g, '');
          const num = Number(rawPrice);
          if (Number.isFinite(num) && num >= 0) price = num;
        }

        const title = titleCol >= 1 ? normalizeRowValue(row.getCell(titleCol).value) || null : null;
        const author = authorCol >= 1 ? normalizeRowValue(row.getCell(authorCol).value) || null : null;
        const publisher = publisherCol >= 1 ? normalizeRowValue(row.getCell(publisherCol).value) || null : null;
        const publishedDate = pubDateCol >= 1 ? normalizeRowValue(row.getCell(pubDateCol).value) || null : null;
        const categories = catCol >= 1 ? normalizeRowValue(row.getCell(catCol).value) || null : null;
        let pageCount: number | null = null;
        if (pageCol >= 1) {
          const rawPage = parseInt(normalizeRowValue(row.getCell(pageCol).value), 10);
          if (Number.isFinite(rawPage) && rawPage > 0) pageCount = rawPage;
        }
        const shelfLocation = shelfCol >= 1 ? normalizeRowValue(row.getCell(shelfCol).value) || null : null;
        const description = descCol >= 1 ? normalizeRowValue(row.getCell(descCol).value) || null : null;
        const coverUrl = coverCol >= 1 ? normalizeRowValue(row.getCell(coverCol).value) || null : null;
        const subtitle = subCol >= 1 ? normalizeRowValue(row.getCell(subCol).value) || null : null;

        rows.push({
          isbn,
          quantity,
          price,
          title,
          author,
          publisher,
          publishedDate,
          categories,
          pageCount,
          shelfLocation,
          description,
          coverUrl,
          subtitle,
          line,
        });
      }
      if (!rows.length) throw new HttpError(400, 'Khong co du lieu hop le');
      resolve(rows);
    } catch (error) {
      reject(error);
    }
  });
}

export const ImportFilteredRowSchema = z.object({
  isbn: z.string(),
  quantity: z.coerce.number().int().positive(),
  price: z.coerce.number().min(0).nullable().optional(),
  title: z.string().nullable().optional(),
  subtitle: z.string().nullable().optional(),
  author: z.string().nullable().optional(),
  publisher: z.string().nullable().optional(),
  published_date: z.string().nullable().optional(),
  page_count: z.coerce.number().int().nullable().optional(),
  categories: z.string().nullable().optional(),
  cover_url: z.string().nullable().optional(),
  shelf_location: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  average_rating: z.coerce.number().nullable().optional(),
  language: z.string().nullable().optional(),
  isbn10: z.string().nullable().optional(),
  isbn13: z.string().nullable().optional(),
});

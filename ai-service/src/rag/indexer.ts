import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { getCollection, resetCollection } from '../clients/chromadb';
import { chunkText } from './embedder';
import { ragService } from '../services/RagService';

interface DocMetadata {
  source: string;
  doc_title: string;
  roles: string;
}

/** Ánh xạ tên tệp Markdown sang tiêu đề tiếng Việt hiển thị của tài liệu thư viện. */
function getDocTitle(filePath: string): string {
  const fileName = path.basename(filePath, '.md');
  const titles: Record<string, string> = {
    'gio-mo-cua': 'Giờ Mở Cửa',
    'quy-dinh-muon-tra': 'Quy Định Mượn Trả',
    'vi-tri-tang': 'Vị Trí Tầng',
    'cau-hoi-thuong-gap': 'Câu Hỏi Thường Gặp',
    'the-loai-sach': 'Thể Loại Sách',
    'quy-dinh-the': 'Quy Định Thẻ',
    'chinh-sach-phat': 'Chính Sách Phạt',
    'quy-dinh-nhan-vien': 'Quy Định Nhân Viên',
    'bao-cao-tai-chinh': 'Báo Cáo Tài Chính',
    'noi-quy-thu-vien': 'Nội Quy Thư Viện',
    'tai-lieu-tong-hop-thu-vien-iuh': 'Sổ Tay Hướng Dẫn & Nội Quy Thư Viện IUH',
  };
  return titles[fileName] || fileName;
}

/** Tìm đường dẫn thư mục `src/docs` tồn tại đầu tiên trong các đường dẫn dự kiến. */
function resolveDocsPath(): string | null {
  const candidates = [
    path.resolve(__dirname, '..', 'docs'),
    path.resolve(__dirname, '..', '..', 'src', 'docs'),
    path.resolve(__dirname, '..', '..', '..', '..', 'src', 'docs'),
    path.resolve(process.cwd(), 'src', 'docs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Tách phần metadata frontmatter YAML và nội dung chính từ văn bản Markdown; nếu thiếu frontmatter thì trả về metadata rỗng để tránh lộ tài liệu. */
export function extractFrontmatter(content: string): { metadata: Record<string, string>; body: string } {
  // Handle optional UTF-8 BOM and both LF and CRLF (Windows) line endings
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const frontmatterMatch = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/);
  if (frontmatterMatch) {
    const metadata: Record<string, string> = {};
    const frontmatterLines = frontmatterMatch[1].split('\n');
    for (const line of frontmatterLines) {
      const colonIndex = line.indexOf(':');
      if (colonIndex > 0) {
        const key = line.substring(0, colonIndex).trim();
        const value = line.substring(colonIndex + 1).trim();
        metadata[key] = value;
      }
    }
    return { metadata, body: frontmatterMatch[2] };
  }
  // BLF-RAG-01: documents without frontmatter must NOT fail-open to `patron`.
  // Return no roles so the document is treated as restricted (skipped at indexing)
  // instead of being silently indexed into the patron collection.
  return { metadata: {}, body: normalized };
}

/** Phân tích chuỗi danh sách vai trò phân cách bằng dấu phẩy và chỉ giữ lại các vai trò hợp lệ gồm `patron`, `staff`, `admin`. */
export function parseRoles(rolesStr: string): string[] {
  return rolesStr
    .split(',')
    .map(r => r.trim())
    .filter(r => r.length > 0 && ['patron', 'staff', 'admin'].includes(r));
}

/** Đặt lại các collection ChromaDB theo vai trò, nạp lại toàn bộ tài liệu Markdown tĩnh và khôi phục các tài liệu do Admin tải lên. */
export async function indexDocuments(): Promise<void> {
  console.log('Starting document indexing...');

  const docsPath = resolveDocsPath();
  const files = docsPath ? fs.readdirSync(docsPath).filter(f => f.endsWith('.md')) : [];

  const roleCollections = ['patron', 'staff', 'admin'];

  // Rescue any Admin-uploaded docs from ChromaDB's persistent volume before resetting collections
  await ragService.snapshotUploadedDocsFromChroma();

  for (const role of roleCollections) {
    await resetCollection(role);
  }

  let totalChunks = 0;

  if (!docsPath || files.length === 0) {
    console.log('No static markdown documents found to index');
  } else {
    console.log(`Found ${files.length} documents to index in ${docsPath}`);

    for (const file of files) {
      const filePath = path.join(docsPath, file);
      const content = fs.readFileSync(filePath, 'utf-8');
      const { metadata, body } = extractFrontmatter(content);
      const docTitle = getDocTitle(filePath);
      const roles = parseRoles(metadata.roles || '');

      console.log(`Processing "${docTitle}": roles=${roles.join(', ') || 'none'}`);

      if (roles.length === 0) {
        console.log(`  => Skipped (no roles assigned)`);
        continue;
      }

      const rawChunks = chunkText(body);
      const chunks = rawChunks.map(c =>
        c.toLowerCase().includes(docTitle.toLowerCase()) ? c : `[${docTitle}] ${c}`,
      );
      console.log(`  => ${chunks.length} chunks`);

      if (chunks.length === 0) continue;

      for (const role of roles) {
        const collection = await getCollection(role);
        const ids = chunks.map(() => randomUUID());
        const metadatas: DocMetadata[] = chunks.map(() => ({
          source: file,
          doc_title: docTitle,
          roles: roles.join(', '),
        }));

        await collection.add({
          ids,
          documents: chunks,
          metadatas: metadatas as any,
        });

        console.log(`  => Indexed into "${role}_kb": ${chunks.length} chunks`);
        totalChunks += chunks.length;
      }
    }
  }

  // Re-index any Admin-uploaded Knowledge Base documents persisted across restarts
  await ragService.rehydrateUploadedDocuments();

  console.log(`Indexing complete: ${totalChunks} static chunks indexed across ${roleCollections.length} collections`);
}

export default { indexDocuments };

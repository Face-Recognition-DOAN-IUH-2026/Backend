import { ChromaClient, Collection } from 'chromadb';
import { config } from '../config';
import { hashEmbeddingFn } from './embedding';

let chromaClient: ChromaClient | null = null;
const collections = new Map<string, Collection>();

/** Khởi tạo và trả về thực thể ChromaClient dùng chung theo cấu hình URL của dịch vụ ChromaDB. */
export function getChromaClient(): ChromaClient {
  if (!chromaClient) {
    chromaClient = new ChromaClient({
      path: config.chromaDbUrl,
    });
  }
  return chromaClient;
}

/** Tạo tên collection trong ChromaDB theo tiền tố cấu hình và vai trò người dùng. */
function getCollectionName(role: string): string {
  return `${config.chromaCollection}-${role}`;
}

/** Lấy hoặc tạo mới collection trong ChromaDB tương ứng với vai trò người dùng và lưu cache trong bộ nhớ. */
export async function getCollection(role: string): Promise<Collection> {
  const key = role || 'patron';
  let col = collections.get(key);
  if (!col) {
    const client = getChromaClient();
    const name = getCollectionName(key);
    try {
      col = await client.getCollection({
        name,
        embeddingFunction: hashEmbeddingFn as any,
      });
    } catch {
      col = await client.createCollection({
        name,
        embeddingFunction: hashEmbeddingFn as any,
      });
    }
    collections.set(key, col);
  }
  return col;
}

/** Xóa và tạo lại collection ChromaDB cho một vai trò cụ thể để làm mới dữ liệu vector. */
export async function resetCollection(role: string): Promise<Collection> {
  const client = getChromaClient();
  const name = getCollectionName(role);
  try {
    await client.deleteCollection({ name });
  } catch {
  }
  collections.delete(role);
  const col = await client.createCollection({
    name,
    embeddingFunction: hashEmbeddingFn as any,
  });
  collections.set(role, col);
  return col;
}

/** Đặt lại toàn bộ các collection ChromaDB cho ba vai trò `patron`, `staff` và `admin`. */
export async function resetAllCollections(): Promise<void> {
  for (const role of ['patron', 'staff', 'admin']) {
    await resetCollection(role);
  }
}

export default { getChromaClient, getCollection, resetCollection, resetAllCollections };

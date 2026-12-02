import { imageSchema, MAX_READ_IMAGE_BYTES } from '@isles/contracts';
import type { Message, MessageImage } from '@isles/contracts';
import { and, eq, inArray } from 'drizzle-orm';
import { HttpError } from '../errors.js';
import { QUERY_CHUNK_SIZE } from './delivery-sql.js';
import { Repository, now } from './repository.js';
import { imageAssets, messages } from './schema.js';

export type ImageRecord = MessageImage & { sha256: string };

/** Keep complete messages within the image budget in the caller's pagination direction. */
export function takeMessagesWithinImageBudget<T extends Pick<Message, 'images'>>(
  messages: T[],
  from: 'start' | 'end' = 'start',
): T[] {
  let bytes = 0;
  let count = 0;
  const ordered = from === 'start' ? messages : [...messages].reverse();
  for (const message of ordered) {
    const size = message.images.reduce((sum, image) => sum + image.size, 0);
    if (bytes + size > MAX_READ_IMAGE_BYTES) break;
    bytes += size;
    count++;
  }
  return from === 'start' ? messages.slice(0, count) : messages.slice(messages.length - count);
}

export class ImageRepository extends Repository {
  get(id: string): ImageRecord;

  get(channelId: string, id: string): ImageRecord;

  get(channelOrId: string, id?: string): ImageRecord {
    const image = this.db
      .select()
      .from(imageAssets)
      .where(
        id === undefined
          ? eq(imageAssets.id, channelOrId)
          : and(eq(imageAssets.id, id), eq(imageAssets.channelId, channelOrId)),
      )
      .get();
    if (!image) throw new HttpError(404, '图片不存在');
    return image;
  }

  find(channelId: string, sha256: string, name: string): ImageRecord | undefined {
    return this.db
      .select()
      .from(imageAssets)
      .where(
        and(
          eq(imageAssets.channelId, channelId),
          eq(imageAssets.sha256, sha256),
          eq(imageAssets.name, name),
        ),
      )
      .get();
  }

  register(input: Omit<ImageRecord, 'createdAt'>): ImageRecord {
    const image = { ...input, createdAt: now() };
    if (!imageSchema.safeParse(image).success || !/^[a-f0-9]{64}$/.test(image.sha256))
      throw new HttpError(400, '图片信息无效');
    return this.store.change(() => {
      this.store.channels.writable(image.channelId);
      this.db
        .insert(imageAssets)
        .values(image)
        .onConflictDoNothing({
          target: [imageAssets.channelId, imageAssets.sha256, imageAssets.name],
        })
        .run();
      return this.find(image.channelId, image.sha256, image.name)!;
    });
  }

  load(rows: (typeof messages.$inferSelect)[]): Map<string, MessageImage> {
    const ids = [...new Set(rows.flatMap((row) => row.imageIds))];
    const images = new Map<string, MessageImage>();
    // Bound each query's parameter count for histories with many images.
    for (let index = 0; index < ids.length; index += QUERY_CHUNK_SIZE) {
      for (const image of this.db
        .select({
          id: imageAssets.id,
          channelId: imageAssets.channelId,
          name: imageAssets.name,
          mimeType: imageAssets.mimeType,
          size: imageAssets.size,
          width: imageAssets.width,
          height: imageAssets.height,
          createdAt: imageAssets.createdAt,
        })
        .from(imageAssets)
        .where(inArray(imageAssets.id, ids.slice(index, index + QUERY_CHUNK_SIZE)))
        .all())
        images.set(image.id, image);
    }
    return images;
  }
}

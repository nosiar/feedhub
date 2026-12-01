export type SourceType = "gmail" | "kakaotalk" | "slack" | "rss" | "telegram" | "youtube" | "naver";

export interface FileAttachment {
  fileName: string;
  mimeType: string;
  fileUrl: string;
  fileSize?: number;
}

export interface FeedItem {
  id: string;
  source: SourceType;
  title: string;
  body: string;
  author: string;
  url?: string;
  timestamp: Date;
  metadata: Record<string, unknown>;
  pinned?: boolean;
  dismissed?: boolean;
}

export interface SyncCursor {
  source: SourceType;
  cursor: string;
  lastSyncedAt: Date;
}

export interface Connector {
  name: SourceType;
  // `refreshed` holds already-ingested items re-fetched to pick up edits; they update
  // an existing doc but never recreate one, so purged items stay gone.
  sync(cursor: string | null): Promise<{ items: FeedItem[]; newCursor: string; refreshed?: FeedItem[] }>;
}

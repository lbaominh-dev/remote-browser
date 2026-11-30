import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { HubDatabase } from '../db/database.ts';

export const PostTemplateInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(4000),
});
export const PostTemplatePatchSchema = PostTemplateInputSchema.partial().extend({
  archived: z.boolean().optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, 'Supply at least one field');

type PostTemplateRow = z.infer<typeof PostTemplateInputSchema> & {
  id: string;
  archived: number;
  created_at: number;
  updated_at: number;
};
type PostTemplate = Omit<PostTemplateRow, 'archived'> & { archived: boolean };

function toTemplate(row: PostTemplateRow): PostTemplate {
  return { ...row, archived: row.archived === 1 };
}

export class PostTemplateStore {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
  }

  get(id: string): PostTemplate | null {
    const row = this.db.sqlite.prepare('SELECT * FROM post_templates WHERE id = ?').get(id) as PostTemplateRow | undefined;
    return row ? toTemplate(row) : null;
  }

  list(): PostTemplate[] {
    const rows = this.db.sqlite.prepare('SELECT * FROM post_templates ORDER BY archived, updated_at DESC, id').all() as unknown as PostTemplateRow[];
    return rows.map(toTemplate);
  }

  create(input: z.infer<typeof PostTemplateInputSchema>): PostTemplate {
    const id = randomUUID();
    const now = Date.now();
    this.db.sqlite.prepare(`
      INSERT INTO post_templates (id, title, content, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, input.title, input.content, now, now);
    return { id, ...input, archived: false, created_at: now, updated_at: now };
  }

  update(id: string, patch: z.infer<typeof PostTemplatePatchSchema>): PostTemplate | null {
    const current = this.get(id);
    if (!current) return null;
    const next = { ...current, ...patch, updated_at: Date.now() };
    this.db.sqlite.prepare(`
      UPDATE post_templates SET title = ?, content = ?, archived = ?, updated_at = ? WHERE id = ?
    `).run(next.title, next.content, Number(next.archived), next.updated_at, id);
    return next;
  }
}

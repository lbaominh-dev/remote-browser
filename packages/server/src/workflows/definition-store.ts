import { randomUUID } from 'node:crypto';
import { CreateWorkflowSchema } from '../../../shared/src/index.ts';
import type { WorkflowDefinition } from '../../../shared/src/index.ts';
import type { HubDatabase } from '../db/database.ts';

type WorkflowRow = Omit<WorkflowDefinition, 'steps'> & { steps: string };

export class WorkflowDefinitionStore {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
  }

  create(input: unknown): WorkflowDefinition {
    const definition = CreateWorkflowSchema.parse(input);
    const id = randomUUID();
    const created_at = Date.now();
    this.db.sqlite.prepare(`
      INSERT INTO workflow_definitions (id, name, description, steps, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, definition.name, definition.description, JSON.stringify(definition.steps), created_at);
    return { id, ...definition, created_at };
  }

  list(): WorkflowDefinition[] {
    const rows = this.db.sqlite.prepare(`
      SELECT id, name, description, steps, created_at
      FROM workflow_definitions
      ORDER BY rowid DESC
    `).all() as unknown as WorkflowRow[];
    return rows.map(({ steps, ...row }) => ({ ...row, steps: JSON.parse(steps) }));
  }
}

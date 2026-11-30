import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';

export async function registerUiRoutes(app: FastifyInstance): Promise<void> {
  const html = await readFile(new URL('./dashboard.html', import.meta.url), 'utf8');

  const serveDashboard = async (
    _request: unknown,
    reply: {
      header: (name: string, value: string) => unknown;
      type: (value: string) => { send: (body: string) => unknown };
    },
  ) => {
    reply.header('Cache-Control', 'no-cache');
    return reply.type('text/html; charset=utf-8').send(html);
  };

  app.get('/', serveDashboard);
  app.get('/admin', serveDashboard);
}

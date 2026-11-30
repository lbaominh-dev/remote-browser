import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { JobStatusSchema, WORKFLOW_NAMES } from '../../../shared/src/index.ts';
import type { DeviceManager } from '../ws/device-manager.ts';
import { facebookDestination, facebookPost } from '../workflows/facebook-target.ts';
import type { JobStore } from './job-store.ts';
import { PostTemplateInputSchema, PostTemplatePatchSchema } from './post-template-store.ts';
import type { PostTemplateStore } from './post-template-store.ts';
import type { JobScheduler } from './scheduler.ts';

const target = {
  device_id: z.string().trim().min(1).max(128).optional(),
  target_tag: z.string().trim().min(1).max(200).optional(),
  scheduled_at: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
};
const PostDestinationSchema = z.string().trim().max(2048).transform((url, ctx) => {
  const destination = facebookDestination(url);
  if (destination) return destination;
  ctx.addIssue({ code: 'custom', message: 'Use the HTTPS URL of a Facebook group or the home feed' });
  return z.NEVER;
});
const CommentPostSchema = z.string().trim().max(2048).transform((url, ctx) => {
  const post = facebookPost(url);
  if (post) return post;
  ctx.addIssue({ code: 'custom', message: 'Use a direct HTTPS permalink to a Facebook post' });
  return z.NEVER;
});
const CreateJobSchema = z.discriminatedUnion('workflow', [
  z.strictObject({
    ...target,
    workflow: z.literal(WORKFLOW_NAMES.FB_CREATE_POST),
    post_template_id: z.uuid(),
    target_url: PostDestinationSchema.optional(),
    target_urls: z.array(PostDestinationSchema).min(1).max(50).optional(),
  }),
  z.strictObject({
    ...target,
    workflow: z.literal(WORKFLOW_NAMES.FB_COMMENT_ON_POST),
    post_url: CommentPostSchema.optional(),
    post_urls: z.array(CommentPostSchema).min(1).max(50).optional(),
    comment_text: z.string().trim().min(1).max(4000),
  }),
]).refine((input) => Boolean(input.device_id) !== Boolean(input.target_tag), {
  path: ['device_id'],
  message: 'Choose either one device or one device tag',
}).refine((input) => input.workflow !== WORKFLOW_NAMES.FB_CREATE_POST ||
  (input.target_url !== undefined) !== (input.target_urls !== undefined), {
  path: ['target_urls'],
  message: 'Provide either one target_url or a list of target_urls',
}).refine((input) => input.workflow !== WORKFLOW_NAMES.FB_COMMENT_ON_POST ||
  (input.post_url !== undefined) !== (input.post_urls !== undefined), {
  path: ['post_urls'],
  message: 'Provide either one post_url or a list of post_urls',
});
const JobQuerySchema = z.object({
  status: JobStatusSchema.optional(),
  device_id: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
type IdParams = { Params: { id: string } };

function reject(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.code(status).send({ ok: false, error: { code, message } });
}

export function registerJobRoutes(app: FastifyInstance, options: {
  postTemplates: PostTemplateStore;
  jobStore: JobStore;
  jobScheduler: JobScheduler;
  deviceManager: DeviceManager;
  handleError: (reply: FastifyReply, error: unknown) => FastifyReply;
}): void {
  const { postTemplates, jobStore, jobScheduler, deviceManager, handleError } = options;

  app.get('/api/post-templates', async () => ({ ok: true, data: postTemplates.list() }));

  app.post('/api/post-templates', async (request, reply) => {
    try {
      const template = postTemplates.create(PostTemplateInputSchema.strict().parse(request.body));
      return reply.code(201).send({ ok: true, data: template });
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.patch<IdParams>('/api/post-templates/:id', async (request, reply) => {
    try {
      const template = postTemplates.update(request.params.id, PostTemplatePatchSchema.parse(request.body));
      return template ? reply.send({ ok: true, data: template })
        : reject(reply, 404, 'NOT_FOUND', 'Post template not found');
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.get('/api/jobs', async (request, reply) => {
    try {
      const jobs = jobStore.listJobs(JobQuerySchema.parse(request.query));
      return reply.send({ ok: true, data: jobs.map((job) => jobScheduler.describeJob(job)) });
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.get<IdParams>('/api/jobs/:id', async (request, reply) => {
    const job = jobStore.getJob(request.params.id);
    return job ? reply.send({ ok: true, data: jobScheduler.describeJob(job) })
      : reject(reply, 404, 'NOT_FOUND', 'Job not found');
  });

  app.post('/api/jobs', async (request, reply) => {
    try {
      const input = CreateJobSchema.parse(request.body);
      if (input.device_id) {
        const device = deviceManager.getDevice(input.device_id);
        if (!device) return reject(reply, 404, 'NOT_FOUND', 'Device not found');
        if (device.status === 'revoked') return reject(reply, 409, 'DEVICE_REVOKED', 'This device was revoked');
      }
      const jobInput = { device_id: input.device_id, workflow: input.workflow, scheduled_at: input.scheduled_at };
      const routing = input.target_tag ? { target_tag: input.target_tag } : {};
      if (input.workflow === WORKFLOW_NAMES.FB_CREATE_POST) {
        const template = postTemplates.get(input.post_template_id);
        if (!template) return reject(reply, 404, 'NOT_FOUND', 'Post template not found');
        if (template.archived) return reject(reply, 409, 'TEMPLATE_ARCHIVED', 'This post template is archived');
        const templatePayload = { ...routing, content: template.content, post_template_id: template.id, post_title: template.title };
        if (input.target_urls) {
          const destinations = [...new Set(input.target_urls)];
          const jobs = jobStore.createJobs(destinations.map((target_url) => ({
            ...jobInput, payload: { ...templatePayload, target_url },
          })));
          return reply.code(201).send({ ok: true, data: jobs.map((job) => jobScheduler.describeJob(job)) });
        }
        const job = jobStore.createJob({ ...jobInput, payload: { ...templatePayload, target_url: input.target_url } });
        return reply.code(201).send({ ok: true, data: jobScheduler.describeJob(job) });
      }
      const commentPayload = { ...routing, comment_text: input.comment_text };
      if (input.post_urls) {
        const postsById = new Map<string, string>();
        for (const { id, url } of input.post_urls) {
          if (!postsById.has(id)) postsById.set(id, url);
        }
        const jobs = jobStore.createJobs(Array.from(postsById.values(), (post_url) => ({
          ...jobInput, payload: { ...commentPayload, post_url },
        })));
        return reply.code(201).send({ ok: true, data: jobs.map((job) => jobScheduler.describeJob(job)) });
      }
      const job = jobStore.createJob({
        ...jobInput, payload: { ...commentPayload, post_url: input.post_url?.url },
      });
      return reply.code(201).send({ ok: true, data: jobScheduler.describeJob(job) });
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.post<IdParams>('/api/jobs/:id/cancel', async (request, reply) => {
    const { id } = request.params;
    const job = jobStore.getJob(id);
    if (!job) return reject(reply, 404, 'NOT_FOUND', 'Job not found');
    if (!jobStore.failPending(id, 'CANCELLED')) {
      return reject(reply, 409, 'JOB_NOT_PENDING', 'Only queued jobs can be cancelled');
    }
    return reply.send({ ok: true, data: jobScheduler.describeJob(jobStore.getJob(id)!) });
  });
}

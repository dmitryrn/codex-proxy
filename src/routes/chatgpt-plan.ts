import { Hono } from 'hono';
import type { ChatGPTPlan } from '../auth/chatgpt-plan.js';

export function planRoutes(plan: ChatGPTPlan) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
        (c.req.method !== 'GET' && c.req.header('origin') !== url.origin)) {
      return c.text('Open the dashboard on http://127.0.0.1', 403);
    }
    await next();
  });
  app.get('/', c => c.json(plan.status()));
  app.post('/start', c => c.redirect(plan.start(new URL(c.req.url).origin), 303));
  app.get('/callback', async c => {
    const ok = await plan.finish(new URL(c.req.url)).catch(() => false);
    return c.text(ok ? 'ChatGPT connected. You can close this tab.' :
      'Sign-in failed. Check plan permissions and restart sign-in from Add Account.', ok ? 200 : 400);
  });
  app.delete('/', async c => c.json({ revoked: await plan.disconnect() }));
  return app;
}

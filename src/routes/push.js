import express from 'express';
import { createRateLimiter } from '../lib/ratelimit.js';
import { getPushConfig, subscribe, unsubscribe, updatePreferences } from '../push/api.js';

// Public push endpoints (anonymous: a device, not an account). CSRF (JSON + same origin) is enforced by the app for every POST/PATCH.
// The logic lives in src/push/api.js; this file only wires it to express and adds the per-address limits.
export function createPushRouter({ pool, config, clock = Date.now }) {
  const router = express.Router();
  const readLimit = createRateLimiter({ limit: 120, windowMs: 60_000, clock });
  const subscribeLimit = createRateLimiter({ limit: 20, windowMs: 3_600_000, clock });
  const changeLimit = createRateLimiter({ limit: 60, windowMs: 600_000, clock });

  router.use((request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });

  const answer = (response, result) => response.status(result.status).json(result.body);
  const handler = (run) => async (request, response, next) => {
    try {
      answer(response, await run(request));
    } catch (error) {
      next(error);
    }
  };

  router.get('/config', readLimit, handler(() => getPushConfig({ pool, config })));
  router.post('/subscribe', subscribeLimit, handler((request) => subscribe({ pool, config, userAgent: request.get('user-agent') ?? '' }, request.body)));
  router.patch('/preferences', changeLimit, handler((request) => updatePreferences({ pool }, request.body)));
  router.post('/unsubscribe', changeLimit, handler((request) => unsubscribe({ pool }, request.body)));
  return router;
}

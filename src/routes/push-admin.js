import express from 'express';
import { getPushSettings, getPushStatus, updatePushSettings } from '../push/admin-api.js';
import { createTestSend } from '../push/test-send.js';

// Dashboard side of push (behind the admin authentication, which sets request.user). The logic and the permission checks live in
// src/push/admin-api.js and src/push/test-send.js; this file only wires them to express.
export function createPushAdminRouter({ pool, config, sender, clock = Date.now }) {
  const router = express.Router();
  const testSend = createTestSend({ pool, config, sender, clock });
  const context = { pool, config, sender };

  const route = (run) => async (request, response, next) => {
    try {
      const result = await run(request);
      return response.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  };

  router.get('/settings', route((request) => getPushSettings(context, request.user)));
  router.put('/settings', route((request) => updatePushSettings(context, request.user, request.body, request.ip ?? null)));
  router.get('/status', route((request) => getPushStatus(context, request.user)));
  router.post('/test', route((request) => testSend(request.user, request.body)));
  return router;
}

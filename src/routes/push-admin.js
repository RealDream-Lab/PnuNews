import express from 'express';
import { createTestSend } from '../push/test-send.js';

// Dashboard side of push (behind the admin authentication, which sets request.user). The logic and the permission check live in
// src/push/test-send.js; this file only wires them to express.
export function createPushAdminRouter({ pool, config, sender, clock = Date.now }) {
  const router = express.Router();
  const testSend = createTestSend({ pool, config, sender, clock });

  router.post('/test', async (request, response, next) => {
    try {
      const result = await testSend(request.user, request.body);
      return response.status(result.status).json(result.body);
    } catch (error) {
      return next(error);
    }
  });
  return router;
}

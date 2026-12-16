/**
 * LOOMED Trace controller.
 * Thin HTTP layer over traceService; auth is mounted on the router.
 */

const traceService = require('../services/traceService');
const { AppError } = require('../middleware/errorHandler');

class TraceController {
  // POST /api/trace/events
  static async ingest(req, res) {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError('Request body must be an object', 400, 'VALIDATION_ERROR');
    }
    for (const key of Object.keys(body)) {
      if (key !== 'events') {
        throw new AppError(`unknown field: ${key}`, 400, 'VALIDATION_ERROR', { field: key });
      }
    }
    const data = await traceService.ingestEvents({ user: req.user, events: body.events });
    res.status(data.accepted > 0 ? 201 : 200).json({ success: true, data });
  }

  // GET /api/trace/events?traceId=&requestId=&eventType=&limit=&cursor=
  static async list(req, res) {
    const data = await traceService.listEvents({
      user: req.user,
      traceId: req.query.traceId,
      requestId: req.query.requestId,
      eventType: req.query.eventType,
      limit: req.query.limit,
      cursor: req.query.cursor,
    });
    res.json({ success: true, data });
  }
}

module.exports = TraceController;

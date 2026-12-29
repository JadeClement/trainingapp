import crypto from 'node:crypto';
import { Router } from 'express';
import pool from '../db/pool.js';
import {
  createWorkout,
  updateWorkout,
  completeWorkout,
  deleteWorkout,
} from '../controllers/workoutsController.js';
import { sync } from '../controllers/stravaController.js';

// A small MCP server, so Claude (and Claude artifacts such as a personal
// dashboard) can read and edit ONE athlete's schedule. Off unless both
// MCP_SECRET (32+ characters) and MCP_USER_EMAIL are set. The secret is part
// of the URL, so treat the whole URL like a password; to cut off access,
// change MCP_SECRET.

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DATE = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD' };
const SPORT = { type: 'string', enum: ['swim', 'bike', 'run', 'strength', 'other', 'rest'] };
const fields = {
  sport: SPORT,
  title: { type: 'string', maxLength: 200 },
  date: DATE,
  minutes: { type: ['number', 'null'], description: 'Planned duration in minutes' },
  distance: { type: ['string', 'null'], description: 'Planned distance with a unit, such as 10km or 2500m' },
  notes: { type: ['string', 'null'], maxLength: 5000 },
  time: { type: ['string', 'null'], description: 'Planned start time, 24-hour HH:MM' },
};

const TOOLS = [
  {
    name: 'get_training',
    description: 'List planned and completed workouts between two dates, plus all races.',
    inputSchema: { type: 'object', properties: { start: DATE, end: DATE }, required: ['start', 'end'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'sync_strava',
    description: 'Bring in new Strava activities since the last sync and match them to planned workouts.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'add_workout',
    description: 'Add a planned workout, or a rest day (sport "rest"), to the schedule.',
    inputSchema: { type: 'object', properties: fields, required: ['sport', 'title', 'date'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'update_workout',
    description: 'Change a workout: move it to another date, rename it, edit the plan, or mark it done or not done.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ...fields, done: { type: 'boolean' } },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: 'delete_workout',
    description: 'Delete a workout from the schedule. This cannot be undone.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

class ToolError extends Error {}

// Runs an existing route handler without HTTP, so both paths share one set of rules.
async function run(handler, userId, { params = {}, body = {} } = {}) {
  let status = 200;
  let data = null;
  const res = {
    status(code) { status = code; return res; },
    json(value) { data = value; return res; },
    end() { return res; },
  };
  try {
    await handler({ userId, targetUserId: userId, params, query: {}, body }, res);
  } catch (err) {
    if (err.publicMessage) throw new ToolError(err.publicMessage);
    throw err;
  }
  if (status >= 400) throw new ToolError(data?.error || 'That did not work');
  return data;
}

function needDate(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new ToolError(`${name} must be a date like 2026-05-31`);
  }
  return value;
}

function needId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw new ToolError('id is not a workout id');
  return value;
}

function slim(w) {
  const d = w.details || {};
  return {
    id: w.id,
    sport: w.sport,
    type: d.activityType || null,
    title: w.title,
    notes: w.notes,
    date: w.date ?? w.scheduledDate,
    done: w.done ?? w.isCompleted,
    strava: Boolean(w.strava_activity_id ?? w.stravaActivityId),
    plannedSeconds: w.planned_duration_seconds ?? w.plannedDurationSeconds ?? null,
    actualSeconds: w.actual_duration_seconds ?? w.actualDurationSeconds ?? null,
    distance: d.distance || null,
    plannedDistance: d.plannedDistance || null,
    time: d.startTime || null,
    startAt: d.startAt || null,
    elapsedSeconds: d.elapsedSeconds || null,
  };
}

function needTime(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new ToolError('time must look like 07:30 or 18:00');
  }
  return value;
}

function plannedSeconds(minutes) {
  if (minutes === null) return null;
  const n = Number(minutes);
  if (!Number.isFinite(n) || n < 0 || n > 2880) throw new ToolError('minutes must be between 0 and 2880');
  return Math.round(n * 60);
}

const handlers = {
  async get_training(userId, { start, end }) {
    needDate(start, 'start');
    needDate(end, 'end');
    const [workouts, races] = await Promise.all([
      pool.query(
        `SELECT id, sport, title, notes, scheduled_date::text AS date, is_completed AS done,
                strava_activity_id, planned_duration_seconds, actual_duration_seconds, details
         FROM workouts WHERE user_id = $1 AND scheduled_date BETWEEN $2 AND $3
         ORDER BY scheduled_date, created_at LIMIT 3000`,
        [userId, start, end]
      ),
      pool.query(
        `SELECT id, name, race_date::text AS date, distance, priority
         FROM races WHERE user_id = $1 ORDER BY race_date, priority`,
        [userId]
      ),
    ]);
    return { workouts: workouts.rows.map(slim), races: races.rows };
  },

  async sync_strava(userId) {
    const { synced } = await run(sync, userId);
    return { synced };
  },

  async add_workout(userId, a) {
    const data = await run(createWorkout, userId, {
      body: {
        sport: a.sport,
        title: String(a.title || '').trim().slice(0, 200),
        scheduledDate: needDate(a.date, 'date'),
        notes: a.notes || null,
        plannedDurationSeconds: a.minutes == null ? null : plannedSeconds(a.minutes),
        details: {
          ...(a.distance ? { distance: String(a.distance).trim().slice(0, 20) } : {}),
          ...(a.time ? { startTime: needTime(a.time) } : {}),
        },
      },
    });
    return { workout: slim(data.workout) };
  },

  async update_workout(userId, a) {
    const id = needId(a.id);
    const body = {};
    if (a.sport !== undefined) body.sport = a.sport;
    if (a.title !== undefined) {
      body.title = String(a.title).trim().slice(0, 200);
      if (!body.title) throw new ToolError('title cannot be empty');
    }
    if (a.date !== undefined) body.scheduledDate = needDate(a.date, 'date');
    if (a.notes !== undefined) body.notes = a.notes || null;
    if (a.minutes !== undefined) body.plannedDurationSeconds = plannedSeconds(a.minutes);
    if (a.distance !== undefined || a.time !== undefined) {
      const row = await pool.query('SELECT details, is_completed, strava_activity_id FROM workouts WHERE id = $1 AND user_id = $2', [id, userId]);
      if (!row.rows[0]) throw new ToolError('Workout not found');
      const details = { ...row.rows[0].details };
      // Once a workout is done, details.distance is what actually happened,
      // so a plan edit goes to plannedDistance instead.
      const key = row.rows[0].is_completed && a.done !== false ? 'plannedDistance' : 'distance';
      if (a.distance) details[key] = String(a.distance).trim().slice(0, 20);
      else if (a.distance !== undefined) delete details[key];
      if (a.time !== undefined) {
        if (row.rows[0].strava_activity_id) throw new ToolError('Strava sets the time of this workout');
        if (a.time) details.startTime = needTime(a.time);
        else delete details.startTime;
      }
      body.details = details;
    }
    if (a.done === false) body.isCompleted = false;

    let data;
    if (Object.keys(body).length) data = await run(updateWorkout, userId, { params: { id }, body });
    if (a.done === true && !data?.workout.isCompleted) {
      const row = await pool.query(
        'SELECT is_completed, actual_duration_seconds FROM workouts WHERE id = $1 AND user_id = $2',
        [id, userId]
      );
      if (!row.rows[0]) throw new ToolError('Workout not found');
      data = await run(completeWorkout, userId, {
        params: { id },
        body: { actualDurationSeconds: row.rows[0].actual_duration_seconds },
      });
    }
    if (!data) throw new ToolError('Nothing to change');
    return { workout: slim(data.workout) };
  },

  async delete_workout(userId, a) {
    await run(deleteWorkout, userId, { params: { id: needId(a.id) } });
    return { deleted: true };
  },
};

async function answer(message, userId) {
  const { method, params = {} } = message;
  if (method === 'initialize') {
    return {
      protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'training-app', title: 'Training App', version: '1.0.0' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'tools/call') {
    if (!Object.hasOwn(handlers, params.name)) {
      const err = new Error('Unknown tool');
      err.rpc = -32602;
      throw err;
    }
    try {
      const data = await handlers[params.name](userId, params.arguments || {});
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    } catch (err) {
      if (!(err instanceof ToolError)) console.error(err);
      const text = err instanceof ToolError ? err.message : 'The training app hit a problem';
      return { isError: true, content: [{ type: 'text', text }] };
    }
  }
  const err = new Error('Method not found');
  err.rpc = -32601;
  throw err;
}

function sameSecret(given) {
  const secret = process.env.MCP_SECRET || '';
  if (secret.length < 32) return false;
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(given), hash(secret));
}

const router = Router();

router.all('/:secret', async (req, res) => {
  const email = process.env.MCP_USER_EMAIL;
  if (!email || !sameSecret(req.params.secret)) return res.status(404).json({ error: 'Not found' });
  if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').end();

  const message = req.body;
  if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  }
  if (message.id === undefined) return res.status(202).end(); // a notification

  try {
    const user = await pool.query('SELECT id FROM users WHERE lower(email) = lower($1)', [email]);
    if (!user.rows[0]) throw new Error('MCP_USER_EMAIL does not match a user');
    return res.json({ jsonrpc: '2.0', id: message.id, result: await answer(message, user.rows[0].id) });
  } catch (err) {
    if (!err.rpc) console.error(err);
    return res.json({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: err.rpc || -32603, message: err.rpc ? err.message : 'Internal error' },
    });
  }
});

export default router;

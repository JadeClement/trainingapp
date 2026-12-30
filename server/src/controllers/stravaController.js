import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import pool from '../db/pool.js';
import {
  getAuthorizeUrl,
  exchangeCodeForToken,
  getValidAccessToken,
  fetchActivities,
  isStravaAllowed,
} from '../services/stravaService.js';
import { mapStravaSportType, detailsWithPreservedPlan } from '../services/stravaMapping.js';
import { estimateTss, recomputeTrainingLoad } from '../services/trainingLoad.js';
import { clearRestOnDate } from './workoutsController.js';

const STATE_COOKIE = 'strava_oauth_state';
const DEFAULT_SYNC_LOOKBACK_DAYS = 90;
// How far behind the newest synced workout a normal sync also looks, for
// activities that reached Strava late.
const LATE_UPLOAD_DAYS = 7;
const LOOKBACK_DAYS = new Set([90, 182, 365]);

// GET /api/strava/connect — reached via a full-page navigation (not fetch),
// protected by requireAuth like any other route, since the JWT cookie is
// sent on top-level same-site navigations just like on normal requests.
export async function connect(req, res) {
  const clientOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
  const result = await pool.query('SELECT email FROM users WHERE id = $1', [req.userId]);
  if (!isStravaAllowed(result.rows[0]?.email)) {
    return res.redirect(`${clientOrigin}/settings?strava=not_allowed`);
  }

  const state = crypto.randomBytes(16).toString('hex');
  res.cookie(STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 10 * 60 * 1000,
  });

  res.redirect(getAuthorizeUrl(state));
}

// GET /api/strava/callback — Strava redirects the browser back here. This is
// still a same-site top-level navigation from the user's perspective, so the
// JWT cookie is present, but we verify it manually (instead of requireAuth)
// so an expired/missing session redirects back to the app instead of
// showing a bare JSON 401.
export async function callback(req, res) {
  const clientOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
  const token = req.cookies?.token;
  if (!token) return res.redirect(`${clientOrigin}/settings?strava=error`);

  let userId;
  try {
    userId = jwt.verify(token, process.env.JWT_SECRET).userId;
  } catch {
    return res.redirect(`${clientOrigin}/settings?strava=error`);
  }

  const { code, state, error } = req.query;
  const expectedState = req.cookies?.[STATE_COOKIE];
  res.clearCookie(STATE_COOKIE);

  if (error || !code || !state || state !== expectedState) {
    return res.redirect(`${clientOrigin}/settings?strava=error`);
  }

  try {
    const tokens = await exchangeCodeForToken(code);
    await pool.query(
      `UPDATE users SET
         strava_athlete_id = $1, strava_access_token = $2, strava_refresh_token = $3,
         strava_token_expires_at = to_timestamp($4)
       WHERE id = $5`,
      [String(tokens.athlete.id), tokens.access_token, tokens.refresh_token, tokens.expires_at, userId]
    );
    res.redirect(`${clientOrigin}/settings?strava=connected`);
  } catch (err) {
    console.error(err);
    res.redirect(`${clientOrigin}/settings?strava=error`);
  }
}

function dateToISO(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

function utcDate(iso) {
  return new Date(`${iso}T00:00:00Z`);
}

function addUtcDays(iso, days) {
  const d = utcDate(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function todayUTC() {
  return new Date().toISOString().slice(0, 10);
}

async function oldestSyncedDate(userId) {
  const result = await pool.query(
    `SELECT MIN(scheduled_date) AS date FROM workouts WHERE user_id = $1 AND source = 'strava_synced'`,
    [userId]
  );
  return dateToISO(result.rows[0]?.date);
}

async function historyCursor(user) {
  const stored = dateToISO(user.strava_history_after);
  if (stored) return stored;
  return (await oldestSyncedDate(user.id)) || todayUTC();
}

async function setHistoryAfter(userId, isoDate) {
  await pool.query('UPDATE users SET strava_history_after = $1 WHERE id = $2', [isoDate, userId]);
}

function metersToDistanceLabel(sport, meters) {
  if (!meters) return null;
  const km = meters / 1000;
  if (sport === 'swim') return `${km.toFixed(3)}km`;
  return `${km.toFixed(1)}km`;
}

// When the activity happened: startTime is the clock time where it took place
// ("14:05"), startAt is the exact moment, for calendars in other time zones.
function startDetails(activity) {
  const local = activity.start_date_local || activity.start_date;
  return {
    startTime: local.slice(11, 16),
    startAt: activity.start_date,
    ...(activity.elapsed_time ? { elapsedSeconds: activity.elapsed_time } : {}),
  };
}

// Activities synced before start times were stored don't have one. Fetch
// them again once and add only the time, leaving everything else as it is.
async function backfillStartTimes(userId, accessToken) {
  const missing = await pool.query(
    `SELECT MIN(scheduled_date)::text AS date FROM workouts
     WHERE user_id = $1 AND strava_activity_id IS NOT NULL AND NOT (details ? 'startAt')`,
    [userId]
  );
  const from = missing.rows[0]?.date;
  if (!from) return;

  // A day early, because scheduled_date is local and Strava filters by UTC.
  const activities = await fetchActivities(accessToken, { after: utcDate(addUtcDays(from, -1)) });
  for (const activity of activities) {
    await pool.query(
      `UPDATE workouts SET details = details || $1::jsonb
       WHERE user_id = $2 AND strava_activity_id = $3 AND NOT (details ? 'startAt')`,
      [JSON.stringify(startDetails(activity)), userId, String(activity.id)]
    );
  }

  // Anything left is no longer on Strava. Mark it so we don't look again.
  const oldestReached = activities.length < 2000;
  if (oldestReached) {
    await pool.query(
      `UPDATE workouts SET details = details || '{"startAt": null}'::jsonb
       WHERE user_id = $1 AND strava_activity_id IS NOT NULL AND NOT (details ? 'startAt')`,
      [userId]
    );
  }
}

// Strava numbers activities as they are uploaded, so an older activity with a
// higher number than any we have was uploaded after the last sync. Anything
// else from those days was already synced, and may since have been edited or
// deleted here, so it is left alone.
function isLateUpload(activity, lastId) {
  return BigInt(activity.id) > BigInt(lastId || 0);
}

async function importActivities(userId, activities) {
  for (const activity of activities) {
    const { sport, activityType } = mapStravaSportType(activity.sport_type || activity.type);
    const tss = estimateTss(activity);
    const scheduledDate = (activity.start_date_local || activity.start_date).slice(0, 10);
    const distance = metersToDistanceLabel(sport, activity.distance);

    const details = { activityType, tss, ...startDetails(activity), ...(distance ? { distance } : {}) };

    // Matching against a planned workout only makes sense for an activity
    // this app hasn't seen before — if it's already synced (e.g. a re-sync
    // whose date window overlaps a previous run), leave it to the ON
    // CONFLICT branch below rather than trying to re-claim its
    // strava_activity_id onto some other row and tripping the unique
    // constraint.
    const alreadySynced = await pool.query(
      'SELECT 1 FROM workouts WHERE strava_activity_id = $1',
      [String(activity.id)]
    );

    if (alreadySynced.rows.length === 0) {
      // Look for a single unmatched planned workout close to this activity's
      // date, same sport — if there's exactly one, this activity is almost
      // certainly that planned session actually happening, so merge into it
      // (keeping the planned title/notes/planned duration) instead of
      // creating a duplicate row. Ambiguous (0 or 2+) candidates fall
      // through to the normal insert-as-new-synced-workout path below.
      const candidates = await pool.query(
        `SELECT id, details FROM workouts
         WHERE user_id = $1 AND source = 'manual' AND strava_activity_id IS NULL
           AND sport = $2 AND scheduled_date BETWEEN $3::date - INTERVAL '1 day' AND $3::date + INTERVAL '1 day'`,
        [userId, sport, scheduledDate]
      );

      if (candidates.rows.length === 1) {
        await pool.query(
          `UPDATE workouts SET
             scheduled_date = $1, is_completed = true, source = 'strava_synced',
             strava_activity_id = $2, actual_duration_seconds = $3, details = $4, updated_at = now()
           WHERE id = $5`,
          [
            scheduledDate,
            String(activity.id),
            activity.moving_time || null,
            detailsWithPreservedPlan(candidates.rows[0].details, details),
            candidates.rows[0].id,
          ]
        );
        await clearRestOnDate(userId, scheduledDate);
        continue;
      }
    }

    await pool.query(
      `INSERT INTO workouts
         (user_id, created_by, sport, title, scheduled_date, is_completed, visibility, source,
          strava_activity_id, actual_duration_seconds, details)
       VALUES ($1, $1, $2, $3, $4, true, 'hidden', 'strava_synced', $5, $6, $7)
       ON CONFLICT (strava_activity_id) WHERE strava_activity_id IS NOT NULL DO UPDATE SET
         sport = EXCLUDED.sport,
         title = CASE WHEN workouts.title_custom THEN workouts.title ELSE EXCLUDED.title END,
         scheduled_date = EXCLUDED.scheduled_date,
         actual_duration_seconds = EXCLUDED.actual_duration_seconds, details = EXCLUDED.details,
         updated_at = now()`,
      [
        userId,
        sport,
        activity.name || activityType,
        scheduledDate,
        String(activity.id),
        activity.moving_time || null,
        details,
      ]
    );
    await clearRestOnDate(userId, scheduledDate);
  }
}

function parseLookbackDays(value) {
  const n = Number(value);
  return LOOKBACK_DAYS.has(n) ? n : null;
}

// GET /api/strava/status
export async function status(req, res) {
  const result = await pool.query(
    'SELECT email, strava_athlete_id, strava_history_after FROM users WHERE id = $1',
    [req.userId]
  );
  const user = result.rows[0];
  const importedFrom = dateToISO(user?.strava_history_after) || (await oldestSyncedDate(req.userId));
  res.json({
    connected: Boolean(user?.strava_athlete_id),
    athleteId: user?.strava_athlete_id || null,
    allowed: isStravaAllowed(user?.email),
    importedFrom,
  });
}

// DELETE /api/strava/disconnect
export async function disconnect(req, res) {
  await pool.query(
    `UPDATE users SET
       strava_athlete_id = NULL, strava_access_token = NULL,
       strava_refresh_token = NULL, strava_token_expires_at = NULL,
       strava_history_after = NULL
     WHERE id = $1`,
    [req.userId]
  );
  res.status(204).end();
}

// POST /api/strava/sync  body: { lookbackDays?: 90 | 182 | 365 }
// Without lookbackDays this is the forward catch-up: new activities since
// the latest synced workout, plus any from the week before it that reached
// Strava late. With it, pull a chunk *before* the current history cursor,
// then rebuild CTL so Progress reflects the older TSS.
export async function sync(req, res) {
  const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
  const user = result.rows[0];

  if (!user.strava_refresh_token) {
    return res.status(400).json({ error: 'Strava is not connected' });
  }

  const lookbackDays = parseLookbackDays(req.body?.lookbackDays);
  const accessToken = await getValidAccessToken(user);

  if (lookbackDays) {
    const cursor = await historyCursor(user);
    const afterISO = addUtcDays(cursor, -lookbackDays);
    const activities = await fetchActivities(accessToken, {
      after: utcDate(afterISO),
      before: utcDate(cursor),
    });

    await importActivities(req.userId, activities);

    const oldestFetched = activities.reduce((min, activity) => {
      const iso = (activity.start_date_local || activity.start_date).slice(0, 10);
      return !min || iso < min ? iso : min;
    }, null);
    const importedFrom = !oldestFetched || oldestFetched <= afterISO ? afterISO : oldestFetched;
    await setHistoryAfter(req.userId, importedFrom);
    await recomputeTrainingLoad(req.userId);

    return res.json({ synced: activities.length, importedFrom, lookbackDays });
  }

  const latest = await pool.query(
    `SELECT MAX(scheduled_date) AS date, MAX(strava_activity_id::bigint)::text AS last_id
     FROM workouts WHERE user_id = $1 AND source = 'strava_synced'`,
    [req.userId]
  );
  const latestDate = dateToISO(latest.rows[0].date);
  const after = latestDate
    ? utcDate(latestDate)
    : new Date(Date.now() - DEFAULT_SYNC_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

  const fetched = await fetchActivities(accessToken, {
    after: latestDate ? utcDate(addUtcDays(latestDate, -LATE_UPLOAD_DAYS)) : after,
  });
  const activities = latestDate
    ? fetched.filter((a) => new Date(a.start_date) >= after || isLateUpload(a, latest.rows[0].last_id))
    : fetched;
  await importActivities(req.userId, activities);
  try {
    await backfillStartTimes(req.userId, accessToken);
  } catch (err) {
    console.error('Could not add start times to older activities', err);
  }

  let importedFrom = dateToISO(user.strava_history_after);
  if (!importedFrom && !latest.rows[0].date) {
    importedFrom = dateToISO(after);
    await setHistoryAfter(req.userId, importedFrom);
  } else if (!importedFrom) {
    importedFrom = await oldestSyncedDate(req.userId);
    if (importedFrom) await setHistoryAfter(req.userId, importedFrom);
  }

  await recomputeTrainingLoad(req.userId);
  res.json({ synced: activities.length, importedFrom });
}

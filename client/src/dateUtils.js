import { formatSportForDistance, parsePinKey, pinMeta } from './activityTypes.js';

export const SPORTS = [
  { value: 'swim', label: 'Swim', color: '#2f7c9e' },
  { value: 'bike', label: 'Bike', color: '#4f8f52' },
  { value: 'run', label: 'Run', color: '#b6503d' },
  { value: 'strength', label: 'Strength', color: '#7c5a94' },
  { value: 'other', label: 'Other', color: '#6c8683' },
];

export const REST_SPORT = { value: 'rest', label: 'Rest', color: '#8a9a97' };

export function isRestSport(sport) {
  return sport === 'rest';
}

export function sportMeta(sport, colorOverrides = null) {
  if (isRestSport(sport)) return REST_SPORT;
  const pinned = parsePinKey(sport);
  if (pinned) {
    const meta = pinMeta(pinned);
    const color = colorOverrides?.[meta.value] ?? meta.color;
    return { ...meta, color };
  }
  const base = SPORTS.find((s) => s.value === sport) || SPORTS[SPORTS.length - 1];
  const color = colorOverrides?.[base.value] ?? base.color;
  return { ...base, color };
}

export function defaultSportColors() {
  return Object.fromEntries(SPORTS.map((s) => [s.value, s.color]));
}

export function toISODate(date) {
  const d = new Date(date);
  const offset = d.getTimezoneOffset();
  const local = new Date(d.getTime() - offset * 60 * 1000);
  return local.toISOString().slice(0, 10);
}

const WEEKDAY_LABELS_SUNDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function weekdayLabels(weekStartsOn = 'monday') {
  if (weekStartsOn === 'sunday') return WEEKDAY_LABELS_SUNDAY;
  return [...WEEKDAY_LABELS_SUNDAY.slice(1), WEEKDAY_LABELS_SUNDAY[0]];
}

export function startOfWeek(date, weekStartsOn = 'monday') {
  const d = new Date(date);
  const day = d.getDay(); // 0 = Sunday
  const offset = weekStartsOn === 'sunday' ? day : (day + 6) % 7;
  d.setDate(d.getDate() - offset);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

export function startOfMonth(date) {
  const d = new Date(date);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function endOfMonth(date) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + 1, 0);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function getWeekDays(anchorDate, weekStartsOn = 'monday') {
  const start = startOfWeek(anchorDate, weekStartsOn);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

// Returns a flat array of dates covering full weeks that contain the month.
export function getMonthGridDays(anchorDate, weekStartsOn = 'monday') {
  const firstOfMonth = startOfMonth(anchorDate);
  const lastOfMonth = endOfMonth(anchorDate);
  const gridStart = startOfWeek(firstOfMonth, weekStartsOn);
  const gridEnd = addDays(startOfWeek(lastOfMonth, weekStartsOn), 6);

  const days = [];
  let cursor = gridStart;
  while (cursor <= gridEnd) {
    days.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return days;
}

// details.startTime is a 24-hour clock time ("14:05").
export function formatStartTime(time) {
  if (!/^\d{2}:\d{2}$/.test(time || '')) return null;
  return new Date(`2000-01-01T${time}:00`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function formatDurationSeconds(seconds) {
  if (seconds === null || seconds === undefined) return null;
  const mins = Math.round(seconds / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function formatDurationFraction(doneSeconds, plannedSeconds) {
  if (!doneSeconds && !plannedSeconds) return null;
  return `${formatDurationSeconds(doneSeconds || 0)} / ${formatDurationSeconds(plannedSeconds || 0)}`;
}

// details.distance is a free-text label ("85.0km", "1.500km", ...) — parse it
// back to meters so weekly/stats totals can be summed across workouts.
export function parseDistanceMeters(distance) {
  if (!distance) return 0;
  const match = String(distance).trim().match(/^([\d.]+)\s*(km|mi|m)$/i);
  if (!match) return 0;
  const value = parseFloat(match[1]);
  if (Number.isNaN(value)) return 0;
  const unit = match[2].toLowerCase();
  if (unit === 'km') return value * 1000;
  if (unit === 'mi') return value * 1609.34;
  return value;
}

function formatKmAmount(meters, decimals) {
  const km = meters / 1000;
  if (decimals != null) return km.toFixed(decimals);
  if (Math.abs(km - Math.round(km)) < 0.05) return String(Math.round(km));
  return km.toFixed(1);
}

function kmDecimals(sport) {
  return formatSportForDistance(sport) === 'swim' ? 3 : undefined;
}

export function formatDistanceMeters(sport, meters) {
  if (!meters) return null;
  return `${formatKmAmount(meters, kmDecimals(sport))}km`;
}

export function formatDistanceFraction(sport, doneMeters, plannedMeters) {
  if (!doneMeters && !plannedMeters) return null;
  const decimals = kmDecimals(sport);
  return `${formatKmAmount(doneMeters, decimals)} / ${formatKmAmount(plannedMeters, decimals)} km`;
}

export function formatDistanceLabel(sport, distance) {
  if (!distance) return null;
  const meters = parseDistanceMeters(distance);
  return formatDistanceMeters(sport, meters) || String(distance).trim();
}

// Planned distance is stored separately so a 20km plan that you actually
// ran as 5km still totals as 5 / 20. Older rows only have details.distance,
// which is the plan while incomplete and the actual once completed.
export function workoutDistanceMeters(workout) {
  const actual = parseDistanceMeters(workout.details?.distance);
  const planned = parseDistanceMeters(workout.details?.plannedDistance) || actual;
  return {
    planned,
    done: workout.isCompleted ? actual : 0,
  };
}

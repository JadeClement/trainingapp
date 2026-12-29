import { useEffect, useMemo, useState, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { WeekLine } from '../components/WeekLine.jsx';
import { WeekStats } from '../components/WeekStats.jsx';
import { ClockIcon, RulerIcon } from '../components/icons.jsx';
import {
  toISODate,
  getWeekDays,
  getMonthGridDays,
  startOfMonth,
  addDays,
  isRestSport,
  formatDurationSeconds,
  formatDistanceLabel,
  formatStartTime,
  weekdayLabels,
} from '../dateUtils.js';
import { useAuth, useSportMeta } from '../context/AuthContext.jsx';
import { useDragReschedule } from '../hooks/useDragReschedule.js';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const AUTO_SYNC_THROTTLE_MS = 5 * 60 * 1000;
const AUTO_SYNC_STORAGE_KEY = 'stravaLastAutoSync';

function parseDateParam(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date();
  const parsed = new Date(`${value}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

export function CalendarPage({ athleteId }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const sportMeta = useSportMeta();
  const weekStartsOn = user?.weekStartsOn === 'sunday' ? 'sunday' : 'monday';
  const viewMode = searchParams.get('view') === 'month' ? 'month' : 'week';
  const dateParam = searchParams.get('date');
  const anchorDate = useMemo(() => parseDateParam(dateParam), [dateParam]);
  const [workouts, setWorkouts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const newWorkoutParams = athleteId ? `&athleteId=${athleteId}` : '';

  const days = useMemo(
    () => (viewMode === 'week' ? getWeekDays(anchorDate, weekStartsOn) : getMonthGridDays(anchorDate, weekStartsOn)),
    [viewMode, anchorDate, weekStartsOn]
  );

  const rangeStart = days[0];
  const rangeEnd = days[days.length - 1];

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.listWorkouts(toISODate(rangeStart), toISODate(rangeEnd), athleteId);
      setWorkouts(data.workouts);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toISODate(rangeStart), toISODate(rangeEnd), athleteId]);

  useEffect(() => {
    load();
  }, [load]);

  // Auto-sync from Strava whenever the app is opened or the tab regains
  // focus, so recent activities show up without a manual "Sync now" trip to
  // Settings. Throttled via localStorage (not sessionStorage, so it survives
  // reloads) rather than a one-shot flag, so a reload after a real gap
  // actually re-syncs, while rapid reloads/tab-switches don't spam Strava.
  // Skipped entirely when viewing an athlete's calendar as a coach — that
  // would sync the coach's own Strava account, not the athlete's.
  useEffect(() => {
    if (athleteId) return;
    function maybeSync() {
      const last = Number(localStorage.getItem(AUTO_SYNC_STORAGE_KEY) || 0);
      if (Date.now() - last < AUTO_SYNC_THROTTLE_MS) return;
      localStorage.setItem(AUTO_SYNC_STORAGE_KEY, String(Date.now()));

      api
        .stravaStatus()
        .then((status) => {
          if (!status.connected) return;
          return api.stravaSync().then(() => load());
        })
        .catch(() => {});
    }

    maybeSync();

    function handleVisibility() {
      if (document.visibilityState === 'visible') maybeSync();
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [athleteId]);

  const workoutsByDate = useMemo(() => {
    const map = {};
    for (const w of workouts) {
      const key = w.scheduledDate;
      if (!map[key]) map[key] = [];
      map[key].push(w);
    }
    return map;
  }, [workouts]);

  function patchCalendarSearch(patch) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        const view = patch.view ?? (next.get('view') === 'month' ? 'month' : 'week');
        const date = patch.date ?? parseDateParam(next.get('date'));

        if (view === 'month') next.set('view', 'month');
        else next.delete('view');

        const iso = toISODate(date);
        if (iso === toISODate(new Date())) next.delete('date');
        else next.set('date', iso);

        return next;
      },
      { replace: true }
    );
  }

  function goPrev() {
    patchCalendarSearch({ date: addDays(anchorDate, viewMode === 'week' ? -7 : -30) });
  }
  function goNext() {
    patchCalendarSearch({ date: addDays(anchorDate, viewMode === 'week' ? 7 : 30) });
  }
  function goToday() {
    patchCalendarSearch({ date: new Date() });
  }

  async function toggleComplete(workout) {
    try {
      if (workout.isCompleted) {
        await api.updateWorkout(workout.id, { isCompleted: false });
      } else {
        await api.completeWorkout(workout.id, {});
      }
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDropOnDay(workout, newDate) {
    setWorkouts((prev) =>
      prev
        .map((w) => (w.id === workout.id ? { ...w, scheduledDate: newDate } : w))
        .filter((w) => isRestSport(workout.sport) || !(isRestSport(w.sport) && w.scheduledDate === newDate))
    );
    try {
      await api.updateWorkout(workout.id, { scheduledDate: newDate });
    } catch (err) {
      setError(err.message);
      load();
    }
  }

  async function markRest(date) {
    if ((workoutsByDate[date] || []).length > 0) return;
    const tempId = `temp-rest-${date}`;
    setWorkouts((prev) => [
      ...prev,
      {
        id: tempId,
        sport: 'rest',
        title: 'Rest',
        scheduledDate: date,
        isCompleted: false,
        details: {},
        visibility: 'hidden',
      },
    ]);
    try {
      const data = await api.createWorkout({ sport: 'rest', title: 'Rest', scheduledDate: date }, athleteId);
      setWorkouts((prev) => prev.map((w) => (w.id === tempId ? data.workout : w)));
    } catch (err) {
      setError(err.message);
      load();
    }
  }

  const { drag, bindDraggable } = useDragReschedule(handleDropOnDay);

  function openNewWorkout(date) {
    navigate(`/workouts/new?date=${date}${newWorkoutParams}`);
  }

  function handleEmptyDayDoubleClick(event, date) {
    if (drag) return;
    if (event.target.closest('a, button, .workout-row, .chip')) return;
    event.preventDefault();
    openNewWorkout(date);
  }

  const monthLabel = anchorDate.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const currentMonth = startOfMonth(anchorDate).getMonth();
  const monthPrefix = toISODate(startOfMonth(anchorDate)).slice(0, 7);
  const monthWorkouts = useMemo(
    () => workouts.filter((w) => w.scheduledDate.startsWith(monthPrefix)),
    [workouts, monthPrefix]
  );
  const today = toISODate(new Date());

  return (
    <div className="calendar-page">
      <div className="calendar-toolbar">
        <div className="calendar-toolbar-nav">
          <button type="button" onClick={goPrev} aria-label="Previous">
            ‹
          </button>
          <button type="button" onClick={goToday}>
            Today
          </button>
          <button type="button" onClick={goNext} aria-label="Next">
            ›
          </button>
          <span className="calendar-label">{monthLabel}</span>
        </div>
        <div className="calendar-toolbar-actions">
          <div className="view-toggle">
            <button
              type="button"
              className={viewMode === 'week' ? 'active' : ''}
              onClick={() => patchCalendarSearch({ view: 'week' })}
            >
              Week
            </button>
            <button
              type="button"
              className={viewMode === 'month' ? 'active' : ''}
              onClick={() => patchCalendarSearch({ view: 'month' })}
            >
              Month
            </button>
          </div>
          <button
            type="button"
            className="primary"
            onClick={() => navigate(`/workouts/new${athleteId ? `?athleteId=${athleteId}` : ''}`)}
          >
            + New workout
          </button>
        </div>
      </div>

      {error && <p className="form-error">{error}</p>}
      {loading && <p className="page-loading">Loading…</p>}

      {viewMode === 'week' ? (
        <div className="week-view">
          <WeekLine
            days={days}
            workoutsByDate={workoutsByDate}
            onSelectDay={openNewWorkout}
          />
          {days.map((day) => {
            const key = toISODate(day);
            const dayWorkouts = workoutsByDate[key] || [];
            return (
              <div
                key={key}
                data-day-key={key}
                className={`week-day ${dayWorkouts.length === 0 ? 'is-empty' : ''} ${key === today ? 'is-today' : ''} ${
                  key < today ? 'is-past' : ''
                } ${drag?.overKey === key ? 'drop-target' : ''}`}
                onDoubleClick={(event) => handleEmptyDayDoubleClick(event, key)}
              >
                <div className="week-day-header">
                  <span>{DAY_NAMES[day.getDay()]}</span>
                  <span className="week-day-date">{day.getDate()}</span>
                  <div className="week-day-header-actions">
                    {dayWorkouts.length === 0 && (
                      <button type="button" className="link-button" onClick={() => markRest(key)}>
                        Rest
                      </button>
                    )}
                    <button
                      type="button"
                      className="link-button"
                      aria-label={`Add workout on ${key}`}
                      onClick={() => openNewWorkout(key)}
                    >
                      +
                    </button>
                  </div>
                </div>
                <div className="week-day-workouts">
                  {dayWorkouts.map((w) => (
                    <WorkoutRow
                      key={w.id}
                      workout={w}
                      onToggle={() => toggleComplete(w)}
                      isDragSource={drag?.workout.id === w.id}
                      dragHandlers={bindDraggable(w)}
                    />
                  ))}
                </div>
              </div>
            );
          })}
          <WeekStats workouts={workouts} />
        </div>
      ) : (
        <div className="month-view">
          <div className="month-grid-header">
            {weekdayLabels(weekStartsOn).map((label) => (
              <div key={label}>{label}</div>
            ))}
          </div>
          <div className="month-grid">
            {days.map((day) => {
              const key = toISODate(day);
              const dayWorkouts = workoutsByDate[key] || [];
              const inMonth = day.getMonth() === currentMonth;
              return (
                <div
                  key={key}
                  data-day-key={key}
                  className={`month-cell ${inMonth ? '' : 'is-outside'} ${dayWorkouts.length === 0 ? 'is-empty' : ''} ${
                    key === today ? 'is-today' : ''
                  } ${drag?.overKey === key ? 'drop-target' : ''}`}
                  onDoubleClick={(event) => handleEmptyDayDoubleClick(event, key)}
                >
                  <span className="month-cell-date">{day.getDate()}</span>
                  <div className="month-cell-chips">
                    {dayWorkouts.map((w) => {
                      const { onClick: onDragClick, ...dragPointerHandlers } = bindDraggable(w, (e) =>
                        e.stopPropagation()
                      );
                      return (
                        <a
                          key={w.id}
                          href={`/workouts/${w.id}/detail`}
                          className={`chip ${isRestSport(w.sport) ? 'is-rest' : ''} ${drag?.workout.id === w.id ? 'is-drag-source' : ''}`}
                          style={isRestSport(w.sport) ? undefined : { backgroundColor: sportMeta(w.sport).color }}
                          title={w.title}
                          onClick={onDragClick}
                          {...dragPointerHandlers}
                        >
                          <WorkoutChipBody workout={w} />
                        </a>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
          <WeekStats workouts={monthWorkouts} title="Month totals" />
        </div>
      )}

      {drag && (
        <div
          className={`chip drag-ghost ${isRestSport(drag.workout.sport) ? 'is-rest' : ''}`}
          style={{
            left: drag.x,
            top: drag.y,
            width: drag.width,
            ...(isRestSport(drag.workout.sport) ? {} : { backgroundColor: sportMeta(drag.workout.sport).color }),
          }}
        >
          <WorkoutChipBody workout={drag.workout} />
        </div>
      )}
    </div>
  );
}

function WorkoutChipBody({ workout }) {
  const duration = formatDurationSeconds(workout.actualDurationSeconds ?? workout.plannedDurationSeconds);
  const distance = formatDistanceLabel(workout.sport, workout.details?.distance);
  return (
    <>
      <div className="chip-title">
        {workout.isCompleted ? '✓ ' : ''}
        {workout.title}
      </div>
      {(duration || distance) && (
        <div className="chip-meta">
          {duration && (
            <span className="chip-meta-item">
              <ClockIcon /> {duration}
            </span>
          )}
          {distance && (
            <span className="chip-meta-item">
              <RulerIcon /> {distance}
            </span>
          )}
        </div>
      )}
    </>
  );
}

function WorkoutRow({ workout, onToggle, isDragSource, dragHandlers }) {
  const sportMeta = useSportMeta();
  const rest = isRestSport(workout.sport);
  const meta = sportMeta(workout.sport);
  const label = workout.details?.activityType || meta.label;
  const time = formatStartTime(workout.details?.startTime);
  const duration = formatDurationSeconds(workout.actualDurationSeconds ?? workout.plannedDurationSeconds);
  const distance = formatDistanceLabel(workout.sport, workout.details?.distance);

  return (
    <div className={`workout-row ${workout.isCompleted ? 'is-completed' : ''} ${rest ? 'is-rest' : ''}`}>
      <span className="sport-dot" style={{ backgroundColor: meta.color }} />
      <a
        href={`/workouts/${workout.id}/detail`}
        className={`workout-row-main ${isDragSource ? 'is-drag-source' : ''}`}
        {...dragHandlers}
      >
        <span className="workout-row-title">{rest && workout.title === 'Rest' ? 'Rest day' : workout.title}</span>
        {!rest && (
          <span className="workout-row-meta">
            {time ? `${time} · ` : ''}
            {label}
            {duration ? ` · ${duration}` : ''}
            {distance ? ` · ${distance}` : ''}
          </span>
        )}
      </a>
      {!rest && (
        <button type="button" className="complete-toggle" onClick={onToggle} aria-label="Toggle complete">
          {workout.isCompleted ? '✓' : '○'}
        </button>
      )}
    </div>
  );
}

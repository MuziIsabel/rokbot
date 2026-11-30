// Local read-only routine inspection tools: ListRoutines and InspectRoutineSchedule.
// Provides offline routine listing, 5-field cron schedule preview in an IANA timezone,
// and read-only filter dry-runs against recorded local routine run events.
import { makeLocalHarnessTool } from './local-state-tools.mjs';

export const LOCAL_ROUTINE_TOOL_NAMES = ['ListRoutines', 'InspectRoutineSchedule'];

const DEFAULT_RUN_PREVIEW = 5;
const MAX_RUN_PREVIEW = 10;
const MAX_SCAN_MINUTES = 366 * 24 * 60;

function parseCronField(expr, min, max, label) {
  const allowed = new Set();
  const parts = String(expr ?? '').split(',');
  if (parts.length === 0) throw new Error(`Empty cron ${label} field.`);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Invalid cron ${label} field "${expr}".`);
    const [rangePart, stepPart] = trimmed.split('/');
    if (trimmed.split('/').length > 2) {
      throw new Error(`Invalid cron step syntax in ${label}: "${trimmed}".`);
    }
    if (stepPart !== undefined && !/^\d+$/.test(stepPart)) {
      throw new Error(`Invalid cron step "${stepPart}" in ${label}.`);
    }
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepPart}" in ${label}.`);
    }
    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new Error(`Invalid cron range "${rangePart}" in ${label}.`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`Invalid cron range "${rangePart}" in ${label}.`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid cron value "${rangePart}" in ${label}.`);
      }
      start = Number(rangePart);
      end = stepPart === undefined ? start : max;
      if (!Number.isInteger(start)) {
        throw new Error(`Invalid cron value "${rangePart}" in ${label}.`);
      }
    }
    if (start < min || end > max) {
      throw new Error(`Cron ${label} value "${trimmed}" out of bounds (${min}-${max}).`);
    }
    for (let value = start; value <= end; value += step) {
      allowed.add(label === 'weekday' && value === 7 ? 0 : value);
    }
  }
  return allowed;
}

/** Parse a standard 5-field cron expression into matching field sets. */
export function parseCronExpression(cron) {
  const fields = String(cron ?? '').trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Expected 5-field cron expression (minute hour day month weekday), got ${fields.length} field(s).`);
  }
  const [minuteExpr, hourExpr, dayExpr, monthExpr, weekdayExpr] = fields;
  return {
    raw: fields.join(' '),
    minuteWildcard: minuteExpr === '*',
    hourWildcard: hourExpr === '*',
    dayWildcard: dayExpr === '*',
    weekdayWildcard: weekdayExpr === '*',
    minutes: parseCronField(minuteExpr, 0, 59, 'minute'),
    hours: parseCronField(hourExpr, 0, 23, 'hour'),
    days: parseCronField(dayExpr, 1, 31, 'day'),
    months: parseCronField(monthExpr, 1, 12, 'month'),
    weekdays: parseCronField(weekdayExpr, 0, 7, 'weekday'),
  };
}

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function getTimeZoneParts(date, formatter) {
  const parts = formatter.formatToParts(date);
  const out = {};
  for (const part of parts) out[part.type] = part.value;
  return {
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    weekday: WEEKDAY_INDEX[out.weekday],
  };
}

function matchesCron(parsed, z) {
  if (!parsed.minutes.has(z.minute)) return false;
  if (!parsed.hours.has(z.hour)) return false;
  if (!parsed.months.has(z.month)) return false;
  const domMatch = parsed.days.has(z.day);
  const dowMatch = parsed.weekdays.has(z.weekday);
  if (!parsed.dayWildcard && !parsed.weekdayWildcard) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

/** Compute the next `count` firing instants for a 5-field cron expression. */
export function computeNextCronRuns(cron, { timeZone = 'UTC', count = DEFAULT_RUN_PREVIEW, fromMs = Date.now() } = {}) {
  const parsed = parseCronExpression(cron);
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
  } catch {
    throw new Error(`Invalid IANA time zone: "${timeZone}".`);
  }
  const hits = [];
  const startMinuteMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  for (let offset = 0; offset < MAX_SCAN_MINUTES && hits.length < count; offset += 1) {
    const candidateMs = startMinuteMs + offset * 60_000;
    const parts = getTimeZoneParts(new Date(candidateMs), formatter);
    if (matchesCron(parsed, parts)) {
      hits.push(new Date(candidateMs).toISOString());
    }
  }
  return hits;
}

function describeTrigger(trigger) {
  if (!trigger || typeof trigger !== 'object') return 'unknown';
  if (trigger.type === 'cron') {
    const schedule = trigger.schedule ?? trigger.cron ?? '';
    return trigger.timeZone ? `cron "${schedule}" (${trigger.timeZone})` : `cron "${schedule}"`;
  }
  if (trigger.type === 'webhook') return 'webhook';
  return String(trigger.type ?? 'unknown');
}

/** Create ListRoutines and InspectRoutineSchedule tools for one bot session. */
export function createLocalRoutineTools({ library, session, defaultTimeZone = 'UTC' }) {
  const listTool = makeLocalHarnessTool(library, {
    name: 'ListRoutines',
    description:
      'List all local routines (scheduled automations) configured for this bot (read-only). ' +
      'Returns id, name, enabled state, trigger schedule, last/next run times, and recorded run counts.',
    schema: {
      type: 'object',
      properties: {
        include_disabled: { type: 'boolean', description: 'Include paused/disabled routines (default true).' },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const store = session?.automations;
      if (!store || typeof store.list !== 'function') {
        throw new Error('Routine storage is unavailable for this bot.');
      }
      const includeDisabled = args.include_disabled !== false;
      const items = store.list() ?? [];
      const filtered = includeDisabled ? items : items.filter((item) => item.isEnabled !== false);
      if (filtered.length === 0) {
        return includeDisabled ? 'No routines are configured for this bot.' : 'No enabled routines are configured.';
      }
      const lines = filtered.map((item) => {
        const runs = typeof store.readRuns === 'function' ? (store.readRuns(item.id) ?? []) : [];
        const status = item.isEnabled === false ? 'paused' : 'enabled';
        const last = item.lastRunAt ? new Date(item.lastRunAt).toISOString() : 'never';
        const next = item.nextRunAt ? new Date(item.nextRunAt).toISOString() : 'unscheduled';
        return `- ${item.name} (id: ${item.id}) [${status}] | trigger: ${describeTrigger(item.trigger)} | runs: ${runs.length} | last: ${last} | next: ${next}`;
      });
      return `Routines (${filtered.length}):\n${lines.join('\n')}`;
    },
  });

  const inspectTool = makeLocalHarnessTool(library, {
    name: 'InspectRoutineSchedule',
    description:
      'Validate a 5-field cron schedule, preview upcoming trigger times in an IANA time zone, ' +
      'and optionally dry-run a text/regex filter against a routine\'s locally recorded run events (read-only).',
    schema: {
      type: 'object',
      properties: {
        routine_id: { type: 'string', description: 'Optional existing routine id to inspect.' },
        cron: { type: 'string', description: 'Optional 5-field cron expression (e.g. "0 9 * * 1-5").' },
        timezone: { type: 'string', description: 'Optional IANA time zone (defaults to routine or Host time zone).' },
        count: { type: 'integer', minimum: 1, maximum: MAX_RUN_PREVIEW, description: `Upcoming runs to preview (1-${MAX_RUN_PREVIEW}, default ${DEFAULT_RUN_PREVIEW}).` },
        filter_pattern: { type: 'string', description: 'Optional pattern to test against stored run event payloads of routine_id.' },
        filter_regex: { type: 'boolean', description: 'Interpret filter_pattern as a case-insensitive regex (default false).' },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const routineId = typeof args.routine_id === 'string' ? args.routine_id.trim() : '';
      let cronExpr = typeof args.cron === 'string' ? args.cron.trim() : '';
      let routine = null;
      if (routineId) {
        const store = session?.automations;
        if (!store) throw new Error('Routine storage is unavailable for this bot.');
        routine = store.get?.(routineId) ?? (store.list?.() ?? []).find((item) => item.id === routineId) ?? null;
        if (!routine) throw new Error(`Routine "${routineId}" was not found.`);
        if (!cronExpr && routine.trigger?.type === 'cron') {
          cronExpr = String(routine.trigger.schedule ?? routine.trigger.cron ?? '').trim();
        }
      }
      if (!cronExpr && !routine) {
        throw new Error('Provide either "cron" or "routine_id" to inspect.');
      }
      const sections = [];
      if (routine) {
        sections.push(`Routine: ${routine.name} (id: ${routine.id}, enabled: ${routine.isEnabled !== false}, trigger: ${describeTrigger(routine.trigger)})`);
      }
      if (cronExpr) {
        const tz = (typeof args.timezone === 'string' && args.timezone.trim())
          || routine?.trigger?.timeZone
          || defaultTimeZone
          || 'UTC';
        const count = Number.isInteger(args.count)
          ? Math.min(Math.max(args.count, 1), MAX_RUN_PREVIEW)
          : DEFAULT_RUN_PREVIEW;
        const nextRuns = computeNextCronRuns(cronExpr, { timeZone: tz, count });
        sections.push(`Cron: "${cronExpr}" (timeZone: ${tz})`);
        sections.push(
          nextRuns.length > 0
            ? `Next ${nextRuns.length} run(s) (UTC ISO):\n${nextRuns.map((iso, i) => `  ${i + 1}. ${iso}`).join('\n')}`
            : 'No matching run occurred within the next 366 days.',
        );
      }
      if (typeof args.filter_pattern === 'string' && args.filter_pattern.trim()) {
        if (!routine) {
          throw new Error('filter_pattern requires "routine_id" so historical run events can be inspected.');
        }
        const rawRuns = session.automations?.readRuns?.(routine.id) ?? [];
        const pattern = args.filter_pattern.trim();
        let matcher;
        if (args.filter_regex) {
          try {
            const re = new RegExp(pattern, 'i');
            matcher = (text) => re.test(text);
          } catch (err) {
            throw new Error(`Invalid filter regex: ${err.message}`);
          }
        } else {
          const needle = pattern.toLowerCase();
          matcher = (text) => text.toLowerCase().includes(needle);
        }
        const matched = [];
        const dropped = [];
        for (const run of rawRuns.slice(0, 50)) {
          const text = String(run.event ?? run.detail ?? '');
          if (!text) continue;
          if (matcher(text)) matched.push({ id: run.id, excerpt: text.slice(0, 120) });
          else dropped.push({ id: run.id, excerpt: text.slice(0, 120) });
        }
        sections.push(
          `Filter dry-run (${matched.length} matched, ${dropped.length} dropped out of ${matched.length + dropped.length} event-bearing runs):` +
          (matched.length > 0
            ? `\nMatched samples:\n${matched.slice(0, 5).map((item) => `  - ${item.id}: ${item.excerpt}`).join('\n')}`
            : '\nMatched samples: none'),
        );
      }
      return sections.join('\n');
    },
  });

  return { tools: [listTool, inspectTool] };
}

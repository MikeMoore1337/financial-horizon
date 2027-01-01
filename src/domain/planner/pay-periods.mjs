import {
  entryDueDate,
  getMonthEvents,
  isActive,
  monthIndex,
  monthKey,
  PAY_PERIOD_PREFIX as PREFIX,
  PAY_PERIODS as periods,
  readPayPeriod,
  shiftMonth,
  weeklyDates,
} from '../../../finance.js';
import { addMonthsAnchored, dayNumber, isoDay } from '../cashflow/calendar.ts';

import { effective, preference } from './payday-rules.ts';

// Human-readable, editable budget assignment. This is not a bank account
// or a claim that the actual calendar date belongs to that period.
export { readPayPeriod };
export function withoutPayPeriod(note) {
  if (typeof note === 'string' && !readPayPeriod(note)) return note;
  return typeof note === 'string'
    ? note
        .split('\n')
        .filter((line) => !line.startsWith(PREFIX))
        .join('\n')
        .trim()
    : '';
}
export function withPayPeriod(note, period) {
  if (period !== '' && !periods.includes(period)) throw Error('Неизвестный расчётный период');
  const comment =
    period && typeof note === 'string'
      ? note
          .split('\n')
          .filter((line) => !line.startsWith(PREFIX))
          .join('\n')
          .trim()
      : withoutPayPeriod(note);
  const text = [period ? PREFIX + period : '', comment].filter(Boolean).join('\n');
  if (Array.from(text).length > 2000) throw Error('Примечание превышает 2000 символов');
  return text;
}

const unassigned = 'Без распределения';

function add(total, amount) {
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(total + amount))
    throw Error('Некорректная сумма расчётного периода');
  return total + amount;
}

// The nearest repeats on both sides of a month boundary. Keep the original
// anchor (e.g. Jan 30 -> Feb 28 -> Mar 30), including multi-month schedules.
function around(entry, month) {
  const start = entry.date;
  if (start >= month + '-01') return [null, start];
  if (entry.recurrence === 'once') return [start, null];
  const every = entry.recurrenceEvery ?? 1;
  if (!Number.isSafeInteger(every) || every < 1 || every > 120)
    throw Error('Некорректная периодичность поступления');
  if (entry.recurrence === 'weekly') {
    const first = dayNumber(start),
      step = every * 7;
    const next = first + Math.ceil((dayNumber(month + '-01') - first) / step) * step;
    return [isoDay(next - step), isoDay(next)];
  }
  const step = every * (entry.recurrence === 'yearly' ? 12 : 1);
  const elapsed = monthIndex(month) - monthIndex(monthKey(start));
  const next = Math.ceil(elapsed / step) * step;
  return [addMonthsAnchored(start, next - step), addMonthsAnchored(start, next)];
}

function group(name) {
  return {
    name,
    incomeCents: 0,
    receivedCents: 0,
    expenseCents: 0,
    settledCents: 0,
    unpaidCents: 0,
    netCents: 0,
    assignments: [],
  };
}

function assign(row, event, key) {
  const unpaidCents = Math.max(0, event.plannedCents - event.paidCents);
  row.expenseCents = add(row.expenseCents, event.plannedCents);
  row.settledCents = add(row.settledCents, event.paidCents);
  row.unpaidCents = add(row.unpaidCents, unpaidCents);
  row.netCents = row.incomeCents - row.expenseCents;
  row.assignments.push({ ...event, key, settledCents: event.paidCents, unpaidCents });
}

function ruleOccurrence(rule, due, income) {
  if (!income || !rule.target) return null;
  const anchor = rule.target[1];
  if (income.recurrence === 'weekly') {
    const start = dayNumber(income.date);
    const step = (income.recurrenceEvery ?? 1) * 7;
    const day = start + Math.floor((dayNumber(due) - start) / step) * step - rule.offset;
    return day >= start ? isoDay(day) : null;
  }
  if (rule.weekly_lag !== undefined) {
    const month = monthKey(due);
    const same = entryDueDate(income, month);
    const latest = same && same <= due ? same : around(income, month)[0];
    return latest && entryDueDate(income, shiftMonth(monthKey(latest), -rule.weekly_lag));
  }
  const m = shiftMonth(
    monthKey(due),
    monthIndex(monthKey(anchor)) - monthIndex(monthKey(rule.date)),
  );
  const day = entryDueDate(income, m);
  return day && day <= due ? day : null;
}

function extraMonths(records, paydays, months, sources) {
  for (const entry of records.values()) {
    for (const x of entry.payday ?? []) {
      if (x.kind === 'move') {
        if (
          [...paydays.values()].some((p) =>
            [x.target, x.original].some((pair) => pair && pair[0] === p.id && pair[1] === p.date),
          )
        )
          months.add(monthKey(x.date));
      }
      if (x.kind !== 'rule' || !x.target) continue;
      const source = sources.get(x.target[0]);
      for (const p of paydays.values()) {
        if (p.id !== x.target[0] || !source) continue;
        if (x.weekly_lag !== undefined) {
          const step = (source.recurrenceEvery ?? 1) * (source.recurrence === 'yearly' ? 12 : 1);
          for (let n = 0; n <= step; n++)
            months.add(shiftMonth(monthKey(p.date), x.weekly_lag + n));
        } else if (source.recurrence === 'weekly') {
          const start = dayNumber(p.date) + x.offset;
          const stop = start + (source.recurrenceEvery ?? 1) * 7;
          for (let n = start; n < stop; n += 28) months.add(monthKey(isoDay(n)));
          months.add(monthKey(isoDay(stop - 1)));
        } else {
          months.add(
            shiftMonth(
              monthKey(p.date),
              monthIndex(monthKey(x.date)) - monthIndex(monthKey(x.target[1])),
            ),
          );
        }
      }
    }
  }
}

// Input is one verified profile snapshot. Calendar rows stay in their own
// month. Exact links, when supplied, name both occurrences in that profile.
export function projectPayPeriods(
  planner,
  month,
  profileId,
  calendar = getMonthEvents(planner, month),
  options,
) {
  if (!profileId || planner.missing) return null;
  const records = new Map(planner.entries.filter(isActive).map((x) => [x.id, x]));
  const labels = new Map();
  let configured = false;
  for (const [source, records] of [
    ['entry', planner.entries],
    ['loan', planner.loans],
  ]) {
    for (const record of records.filter(isActive)) {
      const key = source + ':' + record.id;
      if (labels.has(key)) throw Error('Повторный идентификатор финансовой записи');
      if (
        typeof record.note === 'string' &&
        record.note.split('\n').some((line) => line.startsWith(PREFIX))
      )
        configured = true;
      labels.set(key, readPayPeriod(record.note));
    }
  }
  if (!configured) return [];
  const label = (event) => labels.get(event.source + ':' + event.id);
  const keyOf = (source, id, date) => JSON.stringify([profileId, source, id, date]);
  const timelines = new Map(periods.map((name) => [name, { before: null, next: null, days: [] }]));
  const sources = new Map();
  const nextMonth = shiftMonth(month, 1);
  for (const entry of planner.entries) {
    if (!isActive(entry) || entry.kind !== 'income') continue;
    const line = timelines.get(labels.get('entry:' + entry.id));
    if (!line) continue;
    sources.set(entry.id, entry);
    const [before] = around(entry, month);
    const [, next] = around(entry, nextMonth);
    if (before && (!line.before || line.before.date <= before)) {
      line.before = { date: before, ambiguous: line.before?.date === before };
    }
    if (next && (!line.next || next < line.next)) line.next = next;
  }

  const other = { ...group(unassigned), key: keyOf('unassigned', '', month) };
  const paydays = new Map();
  for (const e of calendar) {
    if (e.kind !== 'income') continue;
    const name = label(e);
    const line = timelines.get(name);
    if (!line) {
      other.incomeCents = add(other.incomeCents, e.plannedCents);
      other.receivedCents = add(other.receivedCents, e.paidCents);
      other.netCents = other.incomeCents;
      continue;
    }
    const key = keyOf(e.source, e.id, e.date);
    const row = {
      ...group(name),
      key,
      id: e.id,
      source: e.source,
      date: e.date,
      incomeCents: add(0, e.plannedCents),
      receivedCents: add(0, e.paidCents),
      netCents: e.plannedCents,
      ...(e.expected ? { expected: e.expected, closed: e.closed } : {}),
    };
    if (paydays.has(key)) throw Error('Повторное поступление');
    paydays.set(key, row);
    const income = records.get(e.id);
    for (const id of new Set(
      (income.payday ?? []).filter((x) => x.kind === 'contribution').map((x) => x.goal),
    )) {
      const rule = effective(income, 'contribution', e.date, id);
      if (!rule) continue;
      const goal = options?.goals.find((g) => g.id === id);
      const config = preference(rule, id, e.date, [e.id, e.date]);
      assign(
        row,
        {
          id,
          source: 'goal',
          title: goal?.title ?? 'Взнос в цель',
          date: e.date,
          category: 'Накопления',
          paidCents: 0,
          plannedCents: rule.amount,
          config,
          attention: false,
          rule,
        },
        keyOf('goal:' + e.id, id, e.date),
      );
    }
    // getMonthEvents sorts by date. A tie cannot be broken by amount or title.
    const last = line.days.at(-1);
    if (last?.date === e.date) last.ambiguous = true;
    else line.days.push({ date: e.date, row, ambiguous: false });
  }

  const months = new Set([month]);
  extraMonths(records, paydays, months, sources);
  const links = new Map();
  for (const link of planner.paydayAssignments ?? []) {
    if (link.profileId !== profileId) continue;
    const key = keyOf(link.source, link.id, link.date);
    const income = sources.get(link.incomeId);
    const targetMonth = monthKey(link.incomeDate);
    const valid =
      income &&
      /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(link.incomeDate) &&
      link.incomeDate <= link.date &&
      (income.recurrence === 'weekly'
        ? weeklyDates(income, targetMonth).includes(link.incomeDate)
        : entryDueDate(income, targetMonth) === link.incomeDate);
    const target = valid ? keyOf('entry', link.incomeId, link.incomeDate) : null;
    links.set(key, links.has(key) && links.get(key) !== target ? null : target);
    if (paydays.has(target)) months.add(monthKey(link.date));
  }
  for (const [name, line] of timelines) {
    if (!line.days.length) continue;
    if (line.next) {
      // The next same-type payday is exclusive, including on the first day.
      for (let m = nextMonth; m + '-01' < line.next; m = shiftMonth(m, 1)) months.add(m);
    } else {
      // A last one-off income can fund finite dated bills, but an open-ended
      // series has no finite total. Never publish a truncated balance.
      for (const e of planner.entries) {
        if (!isActive(e) || e.kind !== 'expense' || labels.get('entry:' + e.id) !== name) continue;
        if (e.recurrence !== 'once') return null;
        if (monthKey(e.date) > month) months.add(monthKey(e.date));
      }
      if (planner.loans.some((l) => isActive(l) && labels.get('loan:' + l.id) === name))
        return null;
    }
  }

  const work =
    planner.entries.length * (1 + planner.settlements.length) +
    planner.loans.length * (1 + planner.loanPayments.length);
  if ((months.size - 1) * work > 10_000_000) return null;
  for (const m of [...months].sort()) {
    for (const e of m === month ? calendar : getMonthEvents(planner, m)) {
      if (e.kind !== 'expense') continue;
      const key = keyOf(e.source, e.id, e.date);
      const entry = e.source === 'entry' && records.get(e.id);
      if (entry?.payday?.length) {
        const rule = effective(entry, 'rule', e.date);
        const move = effective(entry, 'move', e.date);
        if (rule || move) {
          const target = move?.target ?? rule.target;
          const income = sources.get(target[0]);
          const anchor = move ? target[1] : ruleOccurrence(rule, e.date, income);
          const valid =
            income &&
            anchor &&
            (income.recurrence === 'weekly'
              ? weeklyDates(income, monthKey(anchor)).includes(anchor)
              : entryDueDate(income, monthKey(anchor)) === anchor);
          const portion = (pair, plannedCents, paidCents, suffix, available) => {
            if (
              !Number.isSafeInteger(plannedCents) ||
              plannedCents <= 0 ||
              paidCents < 0 ||
              paidCents > plannedCents
            )
              throw Error('Проверьте границы переноса');
            const dest = available
              ? paydays.get(keyOf('entry', ...pair))
              : m === month
                ? other
                : null;
            if (!dest) return;
            const config = preference(rule, e.id, e.date, pair);
            assign(
              dest,
              {
                ...e,
                plannedCents,
                paidCents,
                rule,
                move,
                config,
                attention: !available,
                late: (dest.expected ?? dest.date) > e.date,
              },
              key + suffix,
            );
          };
          const fixed = move?.fixed ?? 0;
          let restPaid = e.paidCents;
          if (fixed) {
            restPaid = options
              ? options.events
                  .filter(
                    (x) =>
                      x.kind === 'pay' &&
                      x.payday[0] === target[0] &&
                      x.payday[1] === anchor &&
                      x.parts[0]?.id === e.id &&
                      x.parts[0].date === e.date,
                  )
                  .reduce((n, x) => add(n, x.total), 0)
              : Math.max(0, e.paidCents - fixed);
            portion(
              move.original,
              fixed,
              e.paidCents - restPaid,
              ':fixed',
              sources.has(move.original[0]),
            );
          }
          portion(
            [target[0], anchor],
            e.plannedCents - fixed,
            restPaid,
            fixed ? ':rest' : '',
            valid,
          );
          continue;
        }
      }
      if (links.has(key)) {
        const target = links.get(key);
        const row = paydays.get(target);
        if (row) assign(row, e, key);
        else if (m === month && !target) assign(other, e, key);
        continue;
      }
      const line = timelines.get(label(e));
      if (line?.next && e.date >= line.next) continue;
      const candidate = line?.days.findLast((day) => day.date <= e.date) ?? line?.before;
      if (!candidate || candidate.ambiguous) {
        if (m === month) assign(other, e, key);
      } else if (candidate.row) assign(candidate.row, e, key);
    }
  }
  const left = new Map(options?.goals.map((g) => [g.id, g.left ?? Number.MAX_SAFE_INTEGER]));
  for (const p of [...paydays.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key),
  )) {
    p.assignments.sort(
      (a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title, 'ru'),
    );
    if (!options) continue;
    for (const row of p.assignments) {
      if (row.source !== 'goal') continue;
      const goal = options.goals.find((g) => g.id === row.id);
      const saved =
        options.configs.find(
          (c) =>
            c.id === row.id &&
            c.date === row.date &&
            c.payday[0] === p.id &&
            c.payday[1] === p.date,
        )?.saved ?? 0;
      const need = Math.max(0, row.plannedCents - saved);
      const remaining = left.get(row.id) ?? 0;
      if (need && (!goal || goal.account !== row.rule.account || remaining < need))
        row.attention = true;
      else left.set(row.id, remaining - need);
    }
  }
  return [...paydays.values(), ...(other.incomeCents || other.assignments.length ? [other] : [])];
}

// Preserve the approved compact summary, including its two fixed labels.
// These display totals are never fed back into the calendar or ledger.
export function payPeriodSummary(rows) {
  if (!rows?.length) return [];
  const result = [...periods, unassigned].map((name) => ({
    name,
    incomeCents: 0,
    expenseCents: 0,
    netCents: 0,
  }));
  for (const row of rows) {
    const summary = result.find((x) => x.name === row.name);
    summary.incomeCents = add(summary.incomeCents, row.incomeCents);
    summary.expenseCents = add(summary.expenseCents, row.expenseCents);
    summary.netCents = summary.incomeCents - summary.expenseCents;
  }
  return result.filter((x) => x.name !== unassigned || x.incomeCents || x.expenseCents);
}

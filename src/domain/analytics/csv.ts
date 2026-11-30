import type { AnalyticsCategory, AnalyticsReport } from './types.ts';
import type { AnalyticsBudgetComparison } from './budget-comparison.ts';

/** Escapes formulas even after leading whitespace/zero-width characters. */
function textCell(value: string): string {
  const escaped = /^[\p{White_Space}\p{Cf}\p{Cc}]*[=+@-]/u.test(value) ? `'${value}` : value;
  return `"${escaped.replaceAll('"', '""')}"`;
}
function amountCell(value: number | null): string {
  if (value === null) return '';
  if (!Number.isSafeInteger(value)) throw new RangeError('CSV содержит нецелую денежную сумму');
  return String(value);
}
function netCell(income: number, expense: number): number {
  if (!Number.isSafeInteger(income) || !Number.isSafeInteger(expense)) {
    throw new RangeError('CSV содержит нецелую денежную сумму');
  }
  const result = BigInt(income) - BigInt(expense);
  if (result > BigInt(Number.MAX_SAFE_INTEGER) || result < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError('CSV: переполнение финансового результата');
  }
  return Number(result);
}
/** An explicit local export; never stores, uploads or logs financial records. */
export function exportAnalyticsCsv(report: AnalyticsReport, options?: {
  budget: AnalyticsBudgetComparison; categories?: readonly AnalyticsCategory[];
}): string {
  const rows: string[][] = [[
    'Дата', 'Тип', 'Категория', 'Доход, коп.', 'Расход, коп.', 'Результат, коп.',
    'План дохода, коп.', 'План расхода, коп.', 'Отклонение потока расходов, коп.',
    'Остаток, коп.', 'Наличие факта',
  ]];
  if (options) rows[0]!.push('Лимит бюджета, коп.','Расходование лимита, коп.',
    'Остаток лимита, коп.','Перерасход, коп.','Исполнение, %','Плановые события, коп.','Статус бюджета');
  const add = (date: string, type: string, category: string, income: number | null,
    expense: number | null, net: number | null, plannedIncome: number | null,
    plannedExpense: number | null, variance: number | null, balance: number | null,
    hasActual: string, budgetFields?: string[]): void => {
    rows.push([textCell(date), textCell(type), textCell(category),
      amountCell(income), amountCell(expense), amountCell(net),
      amountCell(plannedIncome), amountCell(plannedExpense), amountCell(variance),
      amountCell(balance), textCell(hasActual), ...(options ? budgetFields ?? Array<string>(7).fill('') : [])]);
  };
  const coverage = report.monthly.every(item => item.hasActual) ? 'да'
    : report.totals.hasActual ? 'частично' : 'нет';
  add(`${report.period.from}/${report.period.to}`, 'итого', '',
    report.totals.hasActual ? report.totals.incomeMinor : null,
    report.totals.hasActual ? report.totals.expenseMinor : null,
    report.totals.hasActual ? report.totals.netMinor : null,
    report.totals.plannedIncomeMinor, report.totals.plannedExpenseMinor,
    report.totals.expenseVarianceMinor, null, coverage);
  for (const item of report.monthly) {
    add(item.month, 'месяц', '', item.hasActual ? item.incomeMinor : null,
      item.hasActual ? item.expenseMinor : null, item.hasActual ? item.netMinor : null,
      item.plannedIncomeMinor, item.plannedExpenseMinor, item.expenseVarianceMinor,
      null, item.hasActual ? 'да' : 'нет');
  }
  for (const item of report.categories) {
    add(`${report.period.from}/${report.period.to}`, 'категория', item.name,
      item.hasActual ? item.incomeMinor : null, item.hasActual ? item.expenseMinor : null,
      item.hasActual ? netCell(item.incomeMinor, item.expenseMinor) : null,
      null, item.plannedExpenseMinor, null, null, item.hasActual ? 'да' : 'нет');
  }
  for (const item of report.debt) add(item.date, 'долг', '', null, null, null, null, null, null, item.balanceMinor, 'да');
  for (const item of report.reserves) add(item.date, 'обязательный резерв', '', null, null, null, null, null, null, item.balanceMinor, 'да');
  for (const item of report.savings) add(item.date, 'накопления', '', null, null, null, null, null, null, item.balanceMinor, 'да');
  if (options) {
    const {budget}=options;
    if (budget.period.from!==report.period.from || budget.period.to!==report.period.to ||
      budget.months.length!==report.monthly.length || budget.months.some((m,i)=>m.month!==report.monthly[i]?.month)) {
      throw new RangeError('CSV: периоды бюджета и аналитики не совпадают');
    }
    const names = new Map<string,string>();
    for (const item of report.categories) if (item.categoryId!==null) names.set(item.categoryId,item.name);
    for (const item of options.categories??[]) names.set(item.id,item.name);
    const percent = (value:number|null): string => {
      if (value===null) return '';
      if (!Number.isFinite(value)||value<0) throw new RangeError('CSV: неверное исполнение бюджета');
      return value.toFixed(2);
    };
    const fields = (limit:number|null,spent:number|null,remaining:number|null,overrun:number|null,
      used:number|null,planned:number|null,status:string) => [
        amountCell(limit),amountCell(spent),amountCell(remaining),amountCell(overrun),
        percent(used),amountCell(planned),textCell(status)];
    for (const month of budget.months) {
      const status=month.status==='complete'?'подтверждённый месячный отчёт':
        month.status==='partial'?'неполный месяц':'нет данных';
      add(month.month,'бюджет','Все категории',null,null,null,null,null,null,null,
        month.budgetSpentMinor===null?'нет':'да',
        fields(month.limitMinor,month.budgetSpentMinor,month.remainingMinor,month.overrunMinor,
          month.percentUsed,month.plannedEventsMinor,status));
      for (const category of month.categoryBudgets) {
        add(month.month,'бюджет категории',names.get(category.categoryId)??'Неизвестная категория',
          null,null,null,null,null,null,null,'да',
          fields(category.limitMinor,category.spentMinor,category.remainingMinor,category.overrunMinor,
            category.percentUsed,category.plannedMinor,status));
      }
    }
  }
  return '\uFEFF' + rows.map((cells, index) => index === 0 ? cells.map(textCell).join(';') : cells.join(';')).join('\r\n') + '\r\n';
}

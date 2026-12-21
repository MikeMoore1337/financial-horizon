import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { ScenarioWorkspace } from '../../../src/react/cashflow/ScenarioWorkspace.tsx';
import type { ScenarioBasis } from '../../../src/domain/cashflow/scenarios.ts';

const source = (): ScenarioBasis => ({
  cashflow: {openingDate:'2026-12-01',asOfDate:'2026-12-01',horizonMonths:1,
    accounts:[{id:'a',currency:'RUB',openingBalanceCents:2000000}],reserves:[],actuals:[],
    plans:[{id:'salary',kind:'income',amountCents:4000000,dueDate:'2026-12-10'},
      {id:'bill',kind:'obligation',amountCents:2500000,dueDate:'2026-12-05'}]},
  flows:[{id:'salary',seriesId:'salary',title:'Зарплата'},{id:'bill',seriesId:'bill',title:'Платёж'}],
  goals:[],loans:[],loanFacts:[],
});
const button=(name:string)=>screen.getByRole('button',{name,exact:true});
const cell=(name:RegExp,index:number)=>within(screen.getByRole('row',{name})).getAllByRole('cell')[index]?.textContent?.replace(/[\s.]/g,'');
const change=(name:string,value:string)=>fireEvent.change(screen.getByLabelText(name,{exact:true}),{target:{value}});
const form=()=>screen.getByRole('form',{name:'Параметры изменения'});
afterEach(cleanup);
describe('FH42 scenario memory-only workspace',()=>{
  it('creates, names, edits, compares, resets and removes isolated scenarios without changing props',()=>{
    const basis=source(),before=structuredClone(basis);
    render(<StrictMode><ScenarioWorkspace basis={basis} visible /></StrictMode>);
    expect(cell(/Минимум доступных средств/,1)).toContain('−5000,00₽');
    fireEvent.click(button('Создать сценарий'));
    change('Название сценария','Доход раньше');
    fireEvent.click(button('Добавить параметр'));
    change('Тип изменения','change');change('Плановая запись','salary');change('Изменение','date');
    change('Новая дата','2026-12-03');fireEvent.submit(form());
    expect(cell(/Минимум доступных средств/,1)).toContain('20000,00₽');
    expect(screen.getByText(/К базе: \+25[\s.]000,00 ₽/)).toBeTruthy();
    fireEvent.click(button('Создать сценарий'));
    fireEvent.click(button('Добавить параметр'));change('Тип изменения','expense');change('Сумма, ₽','7000');
    change('Дата','2026-12-04');fireEvent.submit(form());
    expect(cell(/Минимум доступных средств/,1)).toContain('−12000,00₽');
    fireEvent.click(button('Доход раньше'));
    expect(cell(/Минимум доступных средств/,1)).toContain('20000,00₽');
    fireEvent.click(screen.getByRole('button',{name:'Изменить параметр 1'}));
    change('Новая дата','2026-12-07');fireEvent.submit(form());
    expect(cell(/Минимум доступных средств/,1)).toContain('−5000,00₽');
    fireEvent.click(button('Сбросить сценарий'));
    expect(cell(/Минимум доступных средств/,0)).toBe(cell(/Минимум доступных средств/,1));
    fireEvent.click(button('Удалить сценарий'));
    expect(screen.queryByRole('button',{name:'Доход раньше',exact:true})).toBeNull();
    fireEvent.click(button('Сценарий 2'));
    expect(cell(/Минимум доступных средств/,1)).toContain('−12000,00₽');
    expect(basis).toEqual(before);
  });
  it('hides results while blocked and rejects invalid amounts without retaining a parameter',()=>{
    const basis=source();
    const {rerender}=render(<ScenarioWorkspace basis={null} visible/>);
    expect(screen.getByRole('status').textContent).toContain('подтвердите начальные остатки');
    rerender(<ScenarioWorkspace basis={basis} visible/>);
    fireEvent.click(button('Создать сценарий'));fireEvent.click(button('Добавить параметр'));
    change('Сумма, ₽','-1');change('Дата','2026-12-04');fireEvent.submit(form());
    expect(screen.getByRole('alert').textContent).toContain('Не удалось рассчитать');
    expect(cell(/Минимум доступных средств/,1)).toContain('−5000,00₽');
    fireEvent.click(button('Отмена'));
    expect(screen.getByText('Изменений пока нет. Сценарий совпадает с базовым планом.')).toBeTruthy();
    rerender(<ScenarioWorkspace basis={null} visible/>);
    expect(screen.queryByRole('table')).toBeNull();
    rerender(<ScenarioWorkspace basis={basis} visible/>);
    fireEvent.click(button('Добавить параметр'));
    change('Тип изменения','change');change('Плановая запись','salary');change('Изменение','date');
    change('Новая дата','2026-12-03');fireEvent.submit(form());
    const changed=source();changed.cashflow={...changed.cashflow,plans:changed.cashflow.plans.filter(p=>p.id!=='salary')};
    rerender(<ScenarioWorkspace basis={changed} visible/>);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Предыдущий результат скрыт');
    fireEvent.click(button('Сбросить сценарий'));
    expect(screen.getByRole('table')).toBeTruthy();
  });
});

it('reopens a versioned scenario read-only and rejects a missing source',()=>{
 const basis=source(), before=JSON.stringify(basis);
 const row={id:'s',kind:'scenario' as const,name:'Поездка',version:1,baseline_date:'2026-11-01',revision:3,horizon:1 as const,archived:false};
 const scenarios=[{...row,edits:[{kind:'reserve' as const,amountCents:10000,date:'2026-12-10',monthly:false}]},
 {...row,id:'z',name:'Старый платёж',edits:[{kind:'change-flow' as const,sourceId:'missing',anchor:'2026-12-10',series:false,cancelled:true}]}];
 render(<ScenarioWorkspace basis={basis} visible archive={{write:false,revision:4,day:'2026-12-01',horizon:1,setHorizon:()=>{},daily:{value:{scenarios,templates:[],authors:{}},load:async()=>{throw Error('unexpected write')}}}}/>);
 const actions=screen.getAllByRole('button',{name:/План изменился/});
 fireEvent.click(actions[0]!);
 expect(screen.getByText(/Исходный план устарел/)).toBeTruthy();
 expect(screen.queryByRole('button',{name:'Сохранить сценарий'})).toBeNull();
 fireEvent.click(actions[1]!);
 expect(screen.getByText(/Параметры несовместимы/)).toBeTruthy();
 expect(JSON.stringify(basis)).toBe(before);
});

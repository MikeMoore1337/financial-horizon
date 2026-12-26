"""Device settings and fresh, profile-scoped notification candidates."""
import hashlib
import logging
import json
import subprocess
from datetime import timedelta, timezone
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from .db import finance_transaction
from .ledger_service import VerifiedFinanceScope, _is_obligation_occurrence
from .snapshot import get_finance_snapshot

MESSAGES = {
    "late": "Проверьте отметку об оплате.",
    "gap": "В прогнозе возможна нехватка средств.",
    "account": "Проверьте счёт перед платежом.",
    "budget": "План расходов превышен.",
    "payment": "Проверьте предстоящие платежи.",
    "renewal": "Скоро продление подписки.",
    "income": "Поступление ещё не отмечено в приложении.",
    "category": "Расходы близки к лимиту.",
    "goal": "Цель достигнута.",
    "weekly": "Готова сводка за неделю.",
    "test": "Проверочное уведомление.",
}


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    types: list[Literal["late","gap","account","budget","payment","renewal","income","category","goal","weekly"]] = Field(max_length=10)
    quiet: bool
    start: int = Field(ge=0, le=23)
    end: int = Field(ge=0, le=23)
    lead: Literal[1,3,7]
    percent: int = Field(ge=1, le=100)
    amounts: bool
    weekday: int = Field(ge=0, le=6)
    weeklyHour: int = Field(ge=0, le=23)

    def effective(self, hour):
        if self.quiet and (hour-self.start)%24 < (self.end-self.start)%24:
            return self.end
        return hour


    def matches(self, local, hour):
        target=local.replace(hour=self.effective(hour),minute=0,second=0,microsecond=0,fold=0)
        # A skipped wall hour is delivered at the first viable hour on the same day.
        actual=target.astimezone(timezone.utc).astimezone(local.tzinfo)
        return actual.date()==local.date() and actual.hour==local.hour and self.effective(local.hour)==local.hour

    def scheduled_day(self, local, hour):
        # A Monday 23:00 summary postponed to Tuesday 08:00 belongs to Monday.
        return local.date()-timedelta(days=int(self.effective(hour)<hour))


def signals(engine, actor, p, day, cfg, weekly=False):
    """Only invoked at selected local time and immediately before display."""
    events = []
    with finance_transaction(engine, verified_user_id=actor, profile_id=p) as session:
        revision = session.execute(text("SELECT revision FROM finance_profiles WHERE id=:p"), {"p":p}).scalar_one()
        rules = session.execute(text("SELECT payload FROM planning_rules WHERE profile_id=:p"), {"p":p}).scalar_one_or_none() or {}
        prefs = session.execute(text("SELECT payment_reminders FROM planner_preferences WHERE profile_id=:p"), {"p":p}).scalar_one_or_none()
        if prefs is not None and not prefs.get("enabled"):
            return {}
        if weekly:
            if "weekly" in cfg.types:
                events.append(("weekly", day.strftime("%G-%V"), None))
        else:
            services = rules.get("services", {})
            paid = {(oid,on):amount for oid,on,amount in session.execute(text("""
              SELECT obligation_id,occurrence_on,sum(amount_minor) FROM settlements
              WHERE profile_id=:p AND voided_at IS NULL AND occurrence_on BETWEEN :a AND :b
              GROUP BY 1,2
            """),dict(p=p,a=(day-timedelta(days=1)).replace(day=1),
                      b=(day+timedelta(days=cfg.lead)).replace(day=1)+timedelta(days=30)))}
            monthly={}
            for (oid,on),value in paid.items():
                key=(oid,on.replace(day=1))
                monthly[key]=monthly.get(key,0)+value
            for oid,start,unit,every,amount,direction in session.execute(text("""
              SELECT id,starts_on,recurrence_unit,recurrence_every,amount_minor,direction
              FROM obligations WHERE profile_id=:p AND deleted_at IS NULL AND starts_on<=:last
            """),dict(p=p,last=day+timedelta(days=cfg.lead))):
                for delta in (-1,0,cfg.lead):
                    on=day+timedelta(days=delta)
                    left=amount-(paid.get((oid,on),0) if unit=="week" else monthly.get((oid,on.replace(day=1)),0))
                    if left<=0 or not _is_obligation_occurrence(start,unit,every,on):
                        continue
                    if str(oid) in rules.get("mutedServices",[]):
                        continue
                    if direction=="income":
                        if delta!=-1:
                            continue
                        kind="income"
                    elif delta<0:
                        kind="late"
                    elif services.get(str(oid)) in ("active","unwanted") and "renewal" in cfg.types:
                        kind="renewal"
                    else:
                        kind="payment"
                    events.append((kind,f"{oid}/{on}/{delta}",left))
    if not weekly and set(cfg.types).intersection({"gap","account","goal","category","budget"}):
        try:
            scope=VerifiedFinanceScope(user_id=actor,profile_id=p)
            state=get_finance_snapshot(engine,scope=scope,limit_entities=5000).body
            if state["revision"]!=revision:
                return {}
            if "next_cursor" in state:
                page=get_finance_snapshot(engine,scope=scope,cursor=state.pop("next_cursor"),limit_entities=5000).body
                if page["revision"]!=revision or "next_cursor" in page:
                    return {}
                state["entities"].extend(page["entities"])
            root=Path(__file__).resolve().parents[2]
            data=json.dumps(dict(actor=actor,state=state,day=str(day),rules=rules,settings=cfg.model_dump()))
            # No shell, request fields in argv, network calls or persistent snapshot files.
            result=subprocess.run(["node","--max-old-space-size=96",str(root/"scripts/assistant-signals.mjs")],
                cwd=root,input=data.encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                timeout=8,check=True)
            events.extend(json.loads(result.stdout))
        except (OSError, subprocess.SubprocessError, ValueError):
            # Do not suppress real payment reminders when analytics are unavailable.
            logging.getLogger(__name__).warning("forecast worker unavailable")
    return {hashlib.sha256(f"{p}/{kind}/{key}".encode()).hexdigest():(kind,value)
            for kind,key,value in events if kind in cfg.types}


def message(events, amounts):
    if len(events)!=1:
        return "Проверьте события в приложении."
    kind,value=next(iter(events.values()))
    body=MESSAGES[kind]
    if amounts and type(value) is int and value>=0:
        body+=f" {value//100},{value%100:02d} ₽"
    return body

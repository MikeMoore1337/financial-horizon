"""Financial profile and user scoped durable claim. Never retry an ambiguous send."""
from hashlib import sha256
from sqlalchemy import text
from .db import finance_transaction


def delivery(engine,actor,profile,endpoint,keys,day,send):
    params=dict(p=profile,u=actor,d=sha256(endpoint.encode()).hexdigest(),
                k=sha256((str(day)+"/"+"/".join(sorted(keys))).encode()).hexdigest())
    where="profile_id=:p AND user_id=:u AND device_key=:d AND event_key=:k"
    def transaction():
        return finance_transaction(engine,verified_user_id=actor,profile_id=profile)
    with transaction() as session:
        session.execute(text("""DELETE FROM alert_deliveries
           WHERE profile_id=:p AND user_id=:u AND next_run_at<now()-interval '35 days'"""),params)
        session.execute(text("""INSERT INTO alert_deliveries
            (profile_id,user_id,device_key,event_key,state,attempts,next_run_at)
            VALUES(:p,:u,:d,:k,'queued',0,now()) ON CONFLICT DO NOTHING"""),params)
    with transaction() as session:
        attempt=session.execute(text("""UPDATE alert_deliveries SET state='sending',attempts=attempts+1
             WHERE """+where+""" AND state IN ('queued','retry') AND attempts<3 AND next_run_at<=now()
             RETURNING attempts"""),params).scalar_one_or_none()
        if attempt is None:
            wait=session.execute(text("""SELECT ceil(extract(epoch FROM next_run_at-now()))
                FROM alert_deliveries WHERE """+where+""" AND state='retry'"""),params).scalar_one_or_none()
            return (429,max(1,int(wait))) if wait is not None else None
    status=send(endpoint)
    retry=status in (429,503) and attempt<3
    params.update(state="retry" if retry else "accepted" if 200<=status<300 else "failed",
                  delay=max(60 if attempt==1 else 180,getattr(status,"delay",0)))
    with transaction() as session:
        session.execute(text("""UPDATE alert_deliveries SET state=:state,
            next_run_at=now()+:delay*interval '1 second' WHERE """+where),params)
    return status,params["delay"] if retry else 0

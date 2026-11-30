import { useMemo } from 'react';
import { LoanReadOnlyComparison } from './LoanReadOnlyComparison';
import { formatRubMinor } from './accounts-view-model';
import { readServerLoanReplaySource } from '../domain/loans/server-replay.ts';

export function ServerLoanComparison({
  actor,
  profileId,
  revision,
  entities,
  loanId,
  asOfDate,
}: {
  actor: string;
  profileId: string;
  revision: number;
  entities: readonly unknown[];
  loanId: string;
  asOfDate: string;
}) {
  const source = useMemo(() => {
    try {
      return readServerLoanReplaySource(
        {
          schema_version: 1,
          profile_id: profileId,
          currency: 'RUB',
          revision,
          entities,
          next_cursor: null,
        },
        profileId,
        actor,
        loanId,
        asOfDate,
      );
    } catch {
      return null;
    }
  }, [actor, profileId, revision, entities, loanId, asOfDate]);
  if (!source)
    return (
      <p className="small-hint" role="status">
        Недостаточно подтверждённых данных для сверки этого кредита.
      </p>
    );
  return (
    <LoanReadOnlyComparison
      key={actor + ':' + profileId + ':' + revision + ':' + loanId + ':' + asOfDate}
      snapshot={source.snapshot}
      bankSchedule={source.bankSchedule}
      serverReplay={source}
      rubles={formatRubMinor}
      formatDate={(value) => value.split('-').reverse().join('.')}
    />
  );
}

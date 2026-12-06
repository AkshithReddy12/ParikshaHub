import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../api';
import { EXAM_ID } from '../demo';
import { isPart } from '../hub';
import { words } from '../format';
import { ErrorText, Loading, useToken } from '../ui';
import { ExamMarks, type MarkedExam } from './Marks';

/**
 * One roll number's marks for board staff (Scenario 10's explanation): per key version, what each revision changed for
 * this sheet, and the normalised marks. The roll number is in the address, so a lookup can be shared.
 */
export function MarksLookup() {
  const token = useToken();
  const [params, setParams] = useSearchParams();
  const rollNo = params.get('rollNo') ?? '';
  const [typed, setTyped] = useState(rollNo);
  const [problem, setProblem] = useState<string | null>(null);
  const marks = useQuery({
    queryKey: ['marks-lookup', token, rollNo],
    enabled: rollNo !== '',
    queryFn: () =>
      api<MarkedExam>(
        `/admin/marks?examId=${encodeURIComponent(EXAM_ID)}&rollNo=${encodeURIComponent(rollNo)}`,
        { token },
      ),
    retry: false,
  });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const r = typed.trim();
    if (!isPart(r)) {
      setProblem('A roll number takes letters and digits only, for example R00000003');
      return;
    }
    setProblem(null);
    setParams({ rollNo: r });
  };
  return (
    <section>
      <h1>Marks lookup</h1>
      <form className="card row" onSubmit={onSubmit}>
        <label>
          Roll number
          <input value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
        <button type="submit">Look up</button>
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
      </form>
      {rollNo && marks.isPending && <Loading what={`marks for ${rollNo}`} />}
      <ErrorText error={marks.error} />
      {marks.data &&
        (marks.data.marks.length === 0 ? (
          <p className="card" data-testid="no-marks">
            The sheet for {rollNo} is in ({words(marks.data.sheetState ?? 'RECEIVED')}) but not
            scored yet: its shift has no published key.
          </p>
        ) : (
          <div data-testid="marks">
            <ExamMarks exam={marks.data} marked="Marked" />
          </div>
        ))}
    </section>
  );
}

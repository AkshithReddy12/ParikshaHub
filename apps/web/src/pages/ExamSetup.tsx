import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../api';
import { EXAM_ID } from '../demo';
import { when, words } from '../format';
import {
  capacityProblem,
  fromLocalInput,
  isCode,
  nearbyProblem,
  browserTimeZone,
  parseCodes,
  shiftTimesProblem,
  toLocalInput,
  type Capacity,
} from '../setup';
import type { Centre, District, ProximityPolicy, Shift } from '../types';
import { Badge, ErrorText, Loading, useAction, useToken } from '../ui';

const formError = (message: string) => new ApiError(422, 'FORM', message);

/**
 * Exam setup (FR-CENT-001..005), for the board administrator: districts, which districts count as nearby, the exam's
 * shifts, and centres with their seats per shift. Every change is audited by the catalog and published to the
 * services that use it; a seat change reaches allocation's next run.
 */
export function ExamSetup() {
  return (
    <section>
      <h1>Exam setup</h1>
      <p className="muted">
        Exam {EXAM_ID}. To close a centre for good, use{' '}
        <Link to="/admin/centres">Cancel a centre</Link>.
      </p>
      <Centres />
      <Shifts />
      <Nearby />
      <Districts />
    </section>
  );
}

function useDistricts() {
  const token = useToken();
  return useQuery({
    queryKey: ['districts', token],
    queryFn: () => api<District[]>('/admin/catalog/districts', { token }),
  });
}

function useShifts() {
  const token = useToken();
  return useQuery({
    queryKey: ['shifts', token],
    queryFn: () =>
      api<Shift[]>(`/admin/catalog/shifts?examId=${encodeURIComponent(EXAM_ID)}`, { token }),
  });
}

export function useCentres(district: string) {
  const token = useToken();
  return useQuery({
    queryKey: ['centres', token, district],
    queryFn: () =>
      api<Centre[]>(`/admin/catalog/centres?district=${encodeURIComponent(district)}`, { token }),
    enabled: district !== '',
  });
}

// ---------------------------------------------------------------------------------------------- Centres and seats

function Centres() {
  const districts = useDistricts();
  const [district, setDistrict] = useState('D01');
  const centres = useCentres(district);
  const shifts = useShifts();
  const [editing, setEditing] = useState<Centre | 'new' | null>(null);

  return (
    <div className="card">
      <h2>Centres and seats</h2>
      <div className="row">
        <label>
          District{' '}
          <select
            name="district"
            value={district}
            onChange={(e) => {
              setDistrict(e.target.value);
              setEditing(null);
            }}
          >
            {(districts.data ?? []).map((d) => (
              <option key={d.code} value={d.code}>
                {d.code} · {d.name}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => setEditing('new')}>
          Add a centre
        </button>
      </div>
      {editing && shifts.data && (
        <CentreForm
          key={editing === 'new' ? 'new' : `${editing.code}:${editing.version}`}
          centre={editing === 'new' ? null : editing}
          district={district}
          shifts={shifts.data}
          onDone={() => setEditing(null)}
        />
      )}
      {centres.isPending ? (
        <Loading what="centres" />
      ) : centres.error ? (
        <ErrorText error={centres.error} />
      ) : centres.data.length === 0 ? (
        <p className="muted">No centres in {district}.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Centre</th>
              <th>Shift</th>
              <th>General</th>
              <th>Ground floor</th>
              <th>Scribes</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {centres.data.map((c) =>
              c.shifts.map((s, i) => (
                <tr key={`${c.code}:${s.shiftId}`} data-testid={`seats-${c.code}-${s.shiftId}`}>
                  {i === 0 && (
                    <td rowSpan={c.shifts.length}>
                      <strong>{c.code}</strong> {c.name}
                      <br />
                      <small className="muted">{c.address}</small>
                    </td>
                  )}
                  <td>{s.shiftId}</td>
                  <td>{s.generalSeats}</td>
                  <td>{s.groundFloorSeats}</td>
                  <td>{s.scribeSlots}</td>
                  <td>
                    <Badge tone={s.status === 'ACTIVE' ? 'ok' : 'bad'}>{words(s.status)}</Badge>
                  </td>
                  {i === 0 && (
                    <td rowSpan={c.shifts.length}>
                      <button
                        type="button"
                        className="link"
                        aria-label={`Edit ${c.code}`}
                        onClick={() => setEditing(c)}
                      >
                        Edit
                      </button>
                    </td>
                  )}
                </tr>
              )),
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

const SEAT_LABEL = {
  generalSeats: 'general seats',
  groundFloorSeats: 'ground-floor seats',
  scribeSlots: 'scribe slots',
} as const;

type SeatsDraft = Record<string, Record<keyof Capacity, string>>;

function CentreForm({
  centre,
  district,
  shifts,
  onDone,
}: {
  centre: Centre | null;
  district: string;
  shifts: Shift[];
  onDone: () => void;
}) {
  const token = useToken();
  const queries = useQueryClient();
  const action = useAction();
  const [code, setCode] = useState(centre?.code ?? '');
  const [name, setName] = useState(centre?.name ?? '');
  const [address, setAddress] = useState(centre?.address ?? '');
  // Cancelled shifts are final: shown, never sent (shifts left out keep what they have).
  const editable = shifts.filter(
    (s) => centre?.shifts.find((x) => x.shiftId === s.id)?.status !== 'CANCELLED',
  );
  const [seats, setSeats] = useState<SeatsDraft>(() =>
    Object.fromEntries(
      editable.map((s) => {
        const now = centre?.shifts.find((x) => x.shiftId === s.id);
        return [
          s.id,
          {
            generalSeats: String(now?.generalSeats ?? 400),
            groundFloorSeats: String(now?.groundFloorSeats ?? 100),
            scribeSlots: String(now?.scribeSlots ?? 10),
          },
        ];
      }),
    ),
  );
  const setSeat = (shiftId: string, field: keyof Capacity, value: string) =>
    setSeats((all) => ({ ...all, [shiftId]: { ...all[shiftId]!, [field]: value } }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const centreCode = code.trim().toUpperCase();
    if (!isCode(centreCode)) {
      action.setError(formError('The centre code is upper-case letters, digits, - or _.'));
      return;
    }
    const body = editable.map((s) => {
      const d = seats[s.id]!;
      return {
        shiftId: s.id,
        generalSeats: Number(d.generalSeats),
        groundFloorSeats: Number(d.groundFloorSeats),
        scribeSlots: Number(d.scribeSlots),
      };
    });
    for (const s of body) {
      const problem = capacityProblem(s);
      if (problem) {
        action.setError(formError(`${s.shiftId}: ${problem}`));
        return;
      }
    }
    const saved = await action.run((key) =>
      api<Centre>(`/admin/catalog/centres/${encodeURIComponent(centreCode)}`, {
        token,
        method: 'PUT',
        body: {
          districtCode: centre?.districtCode ?? district,
          name: name.trim(),
          address: address.trim(),
          shifts: body,
        },
        // The version it was read at: a change made meanwhile is refused, not overwritten.
        headers: { 'idempotency-key': key, 'if-match': `"${centre?.version ?? 0}"` },
      }).then(() => undefined),
    );
    if (saved) {
      await queries.invalidateQueries({ queryKey: ['centres', token] });
      onDone();
    }
  };

  return (
    <form className="form wide card" onSubmit={(e) => void submit(e)}>
      <h3>{centre ? `Edit ${centre.code}` : `New centre in ${district}`}</h3>
      <div className="grid">
        <label>
          Centre code
          <input
            name="centreCode"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            disabled={centre !== null}
            required
          />
        </label>
        <label>
          Name
          <input
            name="centreName"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </label>
        <label>
          Address
          <input
            name="address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            required
          />
        </label>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Shift</th>
            <th>General seats</th>
            <th>Ground-floor seats</th>
            <th>Scribe slots</th>
          </tr>
        </thead>
        <tbody>
          {editable.map((s) => (
            <tr key={s.id}>
              <td>
                {s.id} <small className="muted">{when(s.startsAt)}</small>
              </td>
              {(['generalSeats', 'groundFloorSeats', 'scribeSlots'] as const).map((field) => (
                <td key={field}>
                  <input
                    type="number"
                    min={0}
                    name={`${s.id}-${field}`}
                    aria-label={`${s.id} ${SEAT_LABEL[field]}`}
                    value={seats[s.id]![field]}
                    onChange={(e) => setSeat(s.id, field, e.target.value)}
                    required
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted">
        General plus ground-floor seats are 200 to 1,200 per shift. Allocation uses the new seats in
        its next run; seats already given are not taken back.
      </p>
      <ErrorText error={action.error} />
      <div className="row">
        <button type="submit" disabled={action.busy}>
          {action.busy ? 'Saving…' : 'Save centre'}
        </button>
        <button type="button" className="link" onClick={onDone}>
          Close
        </button>
      </div>
    </form>
  );
}

// -------------------------------------------------------------------------------------------------------- Shifts

function Shifts() {
  const shifts = useShifts();
  const [editing, setEditing] = useState<Shift | null>(null);
  return (
    <div className="card">
      <h2>Shifts</h2>
      {shifts.isPending ? (
        <Loading what="shifts" />
      ) : shifts.error ? (
        <ErrorText error={shifts.error} />
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Shift</th>
              <th>Paper</th>
              <th>Reporting</th>
              <th>Gate closes</th>
              <th>Starts</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shifts.data.map((s) => (
              <tr key={s.id}>
                <td>{s.id}</td>
                <td>{s.paperId}</td>
                <td>{when(s.reportingAt)}</td>
                <td>{when(s.gateClosesAt)}</td>
                <td>{when(s.startsAt)}</td>
                <td>
                  <button
                    type="button"
                    className="link"
                    aria-label={`Edit shift ${s.id}`}
                    onClick={() => setEditing(s)}
                  >
                    Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing && <ShiftForm key={editing.id} shift={editing} onDone={() => setEditing(null)} />}
    </div>
  );
}

function ShiftForm({ shift, onDone }: { shift: Shift; onDone: () => void }) {
  const token = useToken();
  const queries = useQueryClient();
  const action = useAction();
  const [paperId, setPaperId] = useState(shift.paperId);
  const [shown] = useState(() => ({
    reportingAt: toLocalInput(shift.reportingAt),
    gateClosesAt: toLocalInput(shift.gateClosesAt),
    startsAt: toLocalInput(shift.startsAt),
  }));
  const [times, setTimes] = useState(shown);
  // An input shows minutes only: a time left as shown is sent exactly as the catalog has it, not truncated.
  const timeOf = (field: keyof typeof shown) =>
    times[field] === shown[field] ? shift[field] : (fromLocalInput(times[field]) ?? '');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const iso = {
      reportingAt: timeOf('reportingAt'),
      gateClosesAt: timeOf('gateClosesAt'),
      startsAt: timeOf('startsAt'),
    };
    const problem = shiftTimesProblem(iso);
    if (problem) {
      action.setError(formError(problem));
      return;
    }
    const saved = await action.run((key) =>
      api('/admin/catalog/shifts', {
        token,
        method: 'PUT',
        body: [
          { id: shift.id, examId: shift.examId, paperId: paperId.trim().toUpperCase(), ...iso },
        ],
        headers: { 'idempotency-key': key },
      }).then(() => undefined),
    );
    if (saved) {
      await queries.invalidateQueries({ queryKey: ['shifts', token] });
      onDone();
    }
  };

  return (
    <form className="form wide" onSubmit={(e) => void submit(e)}>
      <h3>Edit shift {shift.id}</h3>
      <div className="grid">
        <label>
          Paper
          <input
            name="paperId"
            value={paperId}
            onChange={(e) => setPaperId(e.target.value)}
            required
          />
        </label>
        {(
          [
            ['reportingAt', 'Reporting'],
            ['gateClosesAt', 'Gate closes'],
            ['startsAt', 'Starts'],
          ] as const
        ).map(([field, label]) => (
          <label key={field}>
            {label}
            <input
              type="datetime-local"
              name={field}
              value={times[field]}
              onChange={(e) => setTimes((t) => ({ ...t, [field]: e.target.value }))}
              required
            />
          </label>
        ))}
      </div>
      <p className="muted">
        Times are in your browser's time zone ({browserTimeZone()}). New times are published to
        every centre of the shift, so admit cards drawn from here on show them.
      </p>
      <ErrorText error={action.error} />
      <div className="row">
        <button type="submit" disabled={action.busy}>
          {action.busy ? 'Saving…' : 'Save shift'}
        </button>
        <button type="button" className="link" onClick={onDone}>
          Close
        </button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------------------------------- Nearby districts

function Nearby() {
  const token = useToken();
  const queries = useQueryClient();
  const districts = useDistricts();
  const policies = useQuery({
    queryKey: ['proximity', token],
    queryFn: () => api<ProximityPolicy[]>('/admin/catalog/proximity-policies', { token }),
  });
  const action = useAction();
  const [from, setFrom] = useState('');
  const [nearby, setNearby] = useState('');
  const [published, setPublished] = useState<number | null>(null);
  const latest = policies.data?.at(-1);

  const pick = (code: string) => {
    setFrom(code);
    setNearby((latest?.policy[code] ?? []).join(', '));
    setPublished(null);
    action.reset();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!latest || !districts.data) return;
    const list = parseCodes(nearby);
    const problem = nearbyProblem(
      from,
      list,
      districts.data.map((d) => d.code),
    );
    if (problem) {
      action.setError(formError(problem));
      return;
    }
    // A policy is published whole, as a new version: the latest with this district's list changed.
    let version = 0;
    const saved = await action.run((key) =>
      api<ProximityPolicy>('/admin/catalog/proximity-policies', {
        token,
        // Made from the latest version: if another is published meanwhile, the catalog refuses this one (409).
        body: { policy: { ...latest.policy, [from]: list }, baseVersion: latest.version },
        headers: { 'idempotency-key': key },
      }).then((p) => void (version = p.version)),
    );
    // Either way the latest version is read again: after a refusal the next attempt is made from it, keeping both
    // changes.
    if (saved) setPublished(version);
    await queries.invalidateQueries({ queryKey: ['proximity', token] });
  };

  return (
    <div className="card">
      <h2>Nearby districts</h2>
      <p className="muted">
        Where a candidate may be seated when none of their three districts has room (FR-ALLOC-003).{' '}
        {latest ? `Version ${latest.version} is in use.` : 'No policy yet.'}
      </p>
      {policies.error && <ErrorText error={policies.error} />}
      <form className="form wide" onSubmit={(e) => void submit(e)}>
        <div className="grid">
          <label>
            District
            <select name="nearbyFrom" value={from} onChange={(e) => pick(e.target.value)} required>
              <option value="">Choose…</option>
              {(districts.data ?? []).map((d) => (
                <option key={d.code} value={d.code}>
                  {d.code} · {d.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Nearby districts, in order
            <input
              name="nearby"
              value={nearby}
              onChange={(e) => setNearby(e.target.value)}
              placeholder="D02, D03"
              disabled={!from}
            />
          </label>
        </div>
        <ErrorText error={action.error} />
        {published !== null && (
          <p className="notice" role="status">
            Published version {published}. Allocation uses it from its next run.
          </p>
        )}
        <div>
          <button type="submit" disabled={action.busy || !from || !latest}>
            {action.busy ? 'Publishing…' : 'Publish a new version'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Districts

function Districts() {
  const token = useToken();
  const queries = useQueryClient();
  const districts = useDistricts();
  const action = useAction();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const c = code.trim().toUpperCase();
    if (!isCode(c)) {
      action.setError(formError('The district code is upper-case letters, digits, - or _.'));
      return;
    }
    const saved = await action.run((key) =>
      api('/admin/catalog/districts', {
        token,
        method: 'PUT',
        body: [{ code: c, name: name.trim() }],
        headers: { 'idempotency-key': key },
      }).then(() => undefined),
    );
    if (saved) {
      setCode('');
      setName('');
      await queries.invalidateQueries({ queryKey: ['districts', token] });
    }
  };

  return (
    <div className="card">
      <h2>Districts</h2>
      {districts.isPending ? (
        <Loading what="districts" />
      ) : districts.error ? (
        <ErrorText error={districts.error} />
      ) : (
        <p>{districts.data.map((d) => `${d.code} ${d.name}`).join(' · ')}</p>
      )}
      <form className="form wide" onSubmit={(e) => void submit(e)}>
        <div className="grid">
          <label>
            District code
            <input
              name="districtCode"
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                action.reset();
              }}
              required
            />
          </label>
          <label>
            District name
            <input
              name="districtName"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </label>
        </div>
        <p className="muted">
          A new code adds a district; an existing code renames it. A new district also needs its
          nearby districts.
        </p>
        <ErrorText error={action.error} />
        <div>
          <button type="submit" disabled={action.busy}>
            {action.busy ? 'Saving…' : 'Save district'}
          </button>
        </div>
      </form>
    </div>
  );
}

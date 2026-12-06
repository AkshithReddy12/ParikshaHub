import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../api';
import { DISTRICTS, POSTS, documentsNeeded } from '../demo';
import { when, words } from '../format';
import type { MyApplication, MyDocument, PhotoChange } from '../types';
import { Badge, ErrorText, Loading, useToken } from '../ui';
import { checkFile, uploadFile } from '../upload';

/** The candidate's application: the form until it is submitted, then what was submitted and the photo change. */
export function Application() {
  const token = useToken();
  const mine = useQuery({
    queryKey: ['application', token],
    queryFn: async () => {
      try {
        return await api<MyApplication>('/me/application', { token });
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
  });
  if (mine.isPending) return <Loading what="your application" />;
  if (mine.error) return <ErrorText error={mine.error} />;
  return mine.data ? <Submitted app={mine.data} /> : <ApplicationForm />;
}

function Submitted({ app }: { app: MyApplication }) {
  return (
    <section>
      <h1>Your application</h1>
      <div className="card">
        <p>
          <Badge tone="ok">{words(app.status)}</Badge> Roll number{' '}
          <strong data-testid="roll-no">{app.rollNo}</strong>, submitted {when(app.submittedAt)}.
        </p>
        <dl>
          <dt>Name</dt>
          <dd>{app.fullName}</dd>
          <dt>Date of birth</dt>
          <dd>{app.dob}</dd>
          <dt>Mobile</dt>
          <dd>{app.mobileMasked}</dd>
          <dt>Photo ID</dt>
          <dd>
            {words(app.photoIdType)} ending {app.photoIdLast4}
          </dd>
          <dt>Category</dt>
          <dd>{app.category}</dd>
          <dt>District preferences</dt>
          <dd>{app.districtPrefs.join(', ')}</dd>
          <dt>Posts</dt>
          <dd>{app.postPrefs.join(', ')}</dd>
          <dt>Accessibility</dt>
          <dd>
            {app.needsScribe
              ? 'Scribe (ground floor)'
              : app.needsGroundFloor
                ? 'Ground floor'
                : 'None'}
          </dd>
          <dt>Fee</dt>
          <dd>
            {words(app.feeStatus)}
            {app.feeStatus === 'DUE' && (
              <>
                {' '}
                · <Link to="/me/fees">Pay now</Link>
              </>
            )}
          </dd>
        </dl>
      </div>
      <PhotoChangeCard app={app} />
    </section>
  );
}

/** FR-APP-008: the photo may change after submission, until the cutoff before the candidate's shift. */
function PhotoChangeCard({ app }: { app: MyApplication }) {
  const token = useToken();
  const queries = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<PhotoChange | null>(null);
  const cutoff = app.deadlines.photoCutoffAt;
  const closed = cutoff !== null && Date.parse(cutoff) <= Date.now();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const uploadId = await uploadFile(token, file, 'PHOTO');
      const result = await api<PhotoChange>('/me/application/photo', {
        token,
        method: 'PUT',
        body: { uploadId },
        headers: { 'idempotency-key': key },
      });
      setDone(result);
      setKey(crypto.randomUUID());
      setFile(null);
      await queries.invalidateQueries({ queryKey: ['application', token] });
      await queries.invalidateQueries({ queryKey: ['card', token] });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <h2>Change your photo</h2>
      <p className="muted">
        Current photo: version {app.photoVersion}.{' '}
        {cutoff
          ? `Changes close at ${when(cutoff)}, before your exam shift.`
          : 'Changes are open until a cutoff before your exam shift, once you have a seat.'}
      </p>
      {closed ? (
        <p>Photo changes are closed.</p>
      ) : (
        <form className="form" onSubmit={(e) => void submit(e)}>
          <label>
            New photo (JPEG or PNG, up to 2 MB)
            <input
              type="file"
              name="newPhoto"
              accept="image/jpeg,image/png"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              required
            />
          </label>
          <ErrorText error={error} />
          <button type="submit" disabled={busy || !file}>
            {busy ? 'Uploading…' : 'Change photo'}
          </button>
        </form>
      )}
      {done && (
        <p className="notice" role="status">
          {done.changed
            ? `Photo changed (version ${done.photoVersion}). ${
                done.cardReissue === 'QUEUED_PRIORITY'
                  ? 'Your admit card is being redrawn ahead of the queue; the old one is no longer valid.'
                  : 'Your admit card will use it.'
              }`
            : 'That is already your photo: nothing changed.'}
        </p>
      )}
    </div>
  );
}

interface Draft {
  fullName: string;
  dob: string;
  gender: string;
  guardianName: string;
  mobile: string;
  whatsappCapable: boolean;
  photoIdType: string;
  photoIdNumber: string;
  category: string;
  feeWaiverClaimed: boolean;
  districtPrefs: [string, string, string];
  postPrefs: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

const EMPTY: Draft = {
  fullName: '',
  dob: '',
  gender: 'FEMALE',
  guardianName: '',
  mobile: '',
  whatsappCapable: true,
  photoIdType: 'AADHAAR',
  photoIdNumber: '',
  category: 'GEN',
  feeWaiverClaimed: false,
  districtPrefs: ['D01', 'D02', 'D03'],
  postPrefs: ['P01'],
  needsGroundFloor: false,
  needsScribe: false,
};

function ApplicationForm() {
  const token = useToken();
  const queries = useQueryClient();
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [photo, setPhoto] = useState<File | null>(null);
  const [signature, setSignature] = useState<File | null>(null);
  const [docs, setDocs] = useState<Record<string, File | null>>({});
  const [key] = useState(() => crypto.randomUUID());
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const attached = useQuery({
    queryKey: ['documents', token],
    queryFn: () => api<MyDocument[]>('/me/documents', { token }),
  });
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const accessibility = draft.needsGroundFloor || draft.needsScribe;
  const needed = documentsNeeded(draft.category, accessibility);
  const have = new Set((attached.data ?? []).map((d) => d.docType));

  const problems = (): string | null => {
    if (new Set(draft.districtPrefs).size !== 3) return 'Choose three different districts.';
    if (draft.postPrefs.length === 0) return 'Choose at least one post.';
    for (const [label, f, purpose] of [
      ['Photo', photo, 'PHOTO'],
      ['Signature', signature, 'SIGNATURE'],
    ] as const) {
      if (!f) return `${label}: choose a file.`;
      const p = checkFile(f, purpose);
      if (p) return `${label}: ${p}`;
    }
    for (const d of needed) {
      const f = docs[d.code];
      if (!f && !have.has(d.code)) return `${d.label}: choose a file.`;
      const p = f && checkFile(f, 'DOCUMENT');
      if (p) return `${d.label}: ${p}`;
    }
    return null;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const problem = problems();
    if (problem) {
      setError(new ApiError(422, 'FORM', problem));
      return;
    }
    try {
      setStep('Uploading your photo…');
      const photoUploadId = await uploadFile(token, photo!, 'PHOTO');
      setStep('Uploading your signature…');
      const signatureUploadId = await uploadFile(token, signature!, 'SIGNATURE');
      for (const d of needed) {
        const f = docs[d.code];
        if (!f) continue;
        setStep(`Uploading ${d.label.toLowerCase()}…`);
        const uploadId = await uploadFile(token, f, 'DOCUMENT', d.code);
        await api('/me/documents', { token, body: { docType: d.code, uploadId } });
      }
      await queries.invalidateQueries({ queryKey: ['documents', token] });
      setStep('Submitting…');
      await api<MyApplication>('/me/application', {
        token,
        body: {
          ...draft,
          fullName: draft.fullName.trim(),
          guardianName: draft.guardianName.trim(),
          photoIdNumber: draft.photoIdNumber.trim(),
          needsGroundFloor: draft.needsGroundFloor || draft.needsScribe,
          photoUploadId,
          signatureUploadId,
        },
        headers: { 'idempotency-key': key },
      });
      await queries.invalidateQueries({ queryKey: ['application', token] });
    } catch (err) {
      setError(err);
    } finally {
      setStep(null);
    }
  };

  const busy = step !== null;
  return (
    <section>
      <h1>Apply</h1>
      <p className="muted">
        Fill in every section, then submit once. After submitting you can still change your photo,
        until a cutoff before your exam.
      </p>
      <form className="form wide" onSubmit={(e) => void submit(e)}>
        <fieldset className="card">
          <legend>About you</legend>
          <div className="grid">
            <label>
              Full name
              <input
                name="fullName"
                value={draft.fullName}
                onChange={(e) => set('fullName', e.target.value)}
                minLength={2}
                maxLength={100}
                required
              />
            </label>
            <label>
              Date of birth
              <input
                name="dob"
                type="date"
                value={draft.dob}
                onChange={(e) => set('dob', e.target.value)}
                required
              />
            </label>
            <label>
              Gender
              <select
                name="gender"
                value={draft.gender}
                onChange={(e) => set('gender', e.target.value)}
              >
                <option value="FEMALE">Female</option>
                <option value="MALE">Male</option>
                <option value="OTHER">Other</option>
              </select>
            </label>
            <label>
              Father's, mother's or guardian's name
              <input
                name="guardianName"
                value={draft.guardianName}
                onChange={(e) => set('guardianName', e.target.value)}
                minLength={2}
                maxLength={100}
                required
              />
            </label>
            <label>
              Mobile number
              <input
                name="mobile"
                inputMode="numeric"
                pattern="[6-9][0-9]{9}"
                title="A 10-digit Indian mobile number"
                value={draft.mobile}
                onChange={(e) => set('mobile', e.target.value)}
                required
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                name="whatsappCapable"
                checked={draft.whatsappCapable}
                onChange={(e) => set('whatsappCapable', e.target.checked)}
              />
              This number has WhatsApp
            </label>
          </div>
        </fieldset>

        <fieldset className="card">
          <legend>Photo ID and category</legend>
          <div className="grid">
            <label>
              Photo ID type
              <select
                name="photoIdType"
                value={draft.photoIdType}
                onChange={(e) => set('photoIdType', e.target.value)}
              >
                {['AADHAAR', 'VOTER_ID', 'PAN', 'PASSPORT', 'DRIVING_LICENCE'].map((t) => (
                  <option key={t} value={t}>
                    {words(t)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Photo ID number
              <input
                name="photoIdNumber"
                pattern="[A-Za-z0-9]{6,20}"
                title="6 to 20 letters or digits"
                value={draft.photoIdNumber}
                onChange={(e) => set('photoIdNumber', e.target.value)}
                autoComplete="off"
                required
              />
            </label>
            <label>
              Category
              <select
                name="category"
                value={draft.category}
                onChange={(e) => set('category', e.target.value)}
              >
                {['GEN', 'OBC', 'EWS', 'SC', 'ST'].map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label className="check">
              <input
                type="checkbox"
                name="feeWaiverClaimed"
                checked={draft.feeWaiverClaimed}
                onChange={(e) => set('feeWaiverClaimed', e.target.checked)}
              />
              I claim a fee waiver
            </label>
          </div>
        </fieldset>

        <fieldset className="card">
          <legend>Exam centre and posts</legend>
          <div className="grid">
            {([0, 1, 2] as const).map((i) => (
              <label key={i}>
                District preference {i + 1}
                <select
                  name={`district${i + 1}`}
                  value={draft.districtPrefs[i]}
                  onChange={(e) => {
                    const next = [...draft.districtPrefs] as Draft['districtPrefs'];
                    next[i] = e.target.value;
                    set('districtPrefs', next);
                  }}
                >
                  {DISTRICTS.map((d) => (
                    <option key={d.code} value={d.code}>
                      {d.code} · {d.name}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <div className="checks" role="group" aria-label="Posts">
            {POSTS.map((p) => (
              <label key={p.code} className="check">
                <input
                  type="checkbox"
                  name="post"
                  value={p.code}
                  checked={draft.postPrefs.includes(p.code)}
                  onChange={(e) =>
                    set(
                      'postPrefs',
                      e.target.checked
                        ? [...draft.postPrefs, p.code]
                        : draft.postPrefs.filter((c) => c !== p.code),
                    )
                  }
                />
                {p.name}
              </label>
            ))}
          </div>
          <div className="checks">
            <label className="check">
              <input
                type="checkbox"
                name="needsGroundFloor"
                checked={draft.needsGroundFloor || draft.needsScribe}
                disabled={draft.needsScribe}
                onChange={(e) => set('needsGroundFloor', e.target.checked)}
              />
              I need a ground-floor seat
            </label>
            <label className="check">
              <input
                type="checkbox"
                name="needsScribe"
                checked={draft.needsScribe}
                onChange={(e) => set('needsScribe', e.target.checked)}
              />
              I need a scribe (seated on the ground floor)
            </label>
          </div>
        </fieldset>

        <fieldset className="card">
          <legend>Photo, signature and documents</legend>
          <div className="grid">
            <label>
              Photo (JPEG or PNG, up to 2 MB)
              <input
                type="file"
                name="photo"
                accept="image/jpeg,image/png"
                onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
                required
              />
            </label>
            <label>
              Signature (JPEG or PNG, up to 2 MB)
              <input
                type="file"
                name="signature"
                accept="image/jpeg,image/png"
                onChange={(e) => setSignature(e.target.files?.[0] ?? null)}
                required
              />
            </label>
            {needed.map((d) => (
              <label key={d.code}>
                {d.label} (PDF, JPEG or PNG){have.has(d.code) && <small> · already uploaded</small>}
                <input
                  type="file"
                  name={`doc-${d.code}`}
                  accept="application/pdf,image/jpeg,image/png"
                  onChange={(e) =>
                    setDocs((all) => ({ ...all, [d.code]: e.target.files?.[0] ?? null }))
                  }
                  required={!have.has(d.code)}
                />
              </label>
            ))}
          </div>
        </fieldset>

        <ErrorText error={error} />
        {step && (
          <p className="muted" role="status">
            {step}
          </p>
        )}
        <div>
          <button type="submit" disabled={busy}>
            {busy ? 'Submitting…' : 'Submit application'}
          </button>
        </div>
      </form>
    </section>
  );
}

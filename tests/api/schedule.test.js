import {sessionHeaders} from '../helpers/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../../api/schedule.js';

const session = Buffer.from(JSON.stringify({ sid: 'sid', token: 'token', cookie: 'sid=1' })).toString('base64');
const emptyWeek = () => ({ selectedStudyYear: 2026, selectedTerm: 1, selectedWeek: 7, timetable: { days: {} } });
const response = () => ({ headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; } });

test('additional schedule terms retain their sign, reject malformed input and mismatched responses', async t => {
  const calls=[];
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    const {term}=JSON.parse(options.body);calls.push(term);
    return Response.json({...emptyWeek(),selectedTerm:calls.length===3?1:term});
  });
  for (const [term,expected] of [['-1',200],['-2',200],['-1',502],['-3',400],[['-1'],400],['-1.0',400]]) {
    const res=response();
    await handler({headers:sessionHeaders(session),query:{studentID:'7',year:'2026',week:'7',term}},res);
    assert.equal(res.code,expected);
  }
  assert.deepEqual(calls,[-1,-2,-1]);
});

test('an empty-week retry keeps the initial list of periods and teaching dates',async t=>{
  const meta={studyYearTermMap:{2026:[1,2,-1,-2]},weekList:[1,2,3,4,5,6,7],startSemesterPeriod:'2026-09-01'};
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>Response.json(++calls===1?{...emptyWeek(),...meta}:emptyWeek()));
  const res=response();
  await handler({headers:sessionHeaders(session),query:{studentID:7}},res);
  assert.equal(res.code,200);
  for(const [key,value] of Object.entries(meta)) assert.deepEqual(res.body[key],value);
});

test('a failed schedule retry is never returned as a confirmed empty week', async t => {
  for (const failure of [401, 403, 503, 'timeout', 'invalid_json', 'invalid_shape']) {
    await t.test(String(failure), async t => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (_, options) => {
        calls.push(JSON.parse(options.body));
        if (calls.length === 1) return { status: 200, text: async () => JSON.stringify(emptyWeek()) };
        if (failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
        return { status: typeof failure === 'string' ? 200 : failure, text: async () => failure === 'invalid_shape' ? 'null' : 'not JSON' };
      });
      const res = response();
      await handler({ headers: { ...sessionHeaders(session) }, query: { studentID: 7 } }, res);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1], { studentTypeID: 1, statusID: 1, disciplineStudyLanguageIds: [1, 2, 3], streamType: 1, studyYear: 2026, term: 1, week: 7 });
      assert.equal(res.code, failure === 401 ? 401 : 502);
      assert.equal(res.body.error, failure === 401 ? 'session_expired'
        : failure === 'timeout' ? 'platonus_unreachable' : typeof failure === 'string' ? 'platonus_bad_json' : 'platonus_bad_status');
      assert.equal(res.body.timetable, undefined);
      assert.equal(res.body.detail, typeof failure === 'number' && failure !== 401 ? 'schedule_calculate' : undefined);
      assert.match(res.headers['Cache-Control'], /no-store/);
    });
  }
});

test('a forbidden initial request reports the failing stage without triggering session renewal', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ status: 403, text: async () => '' }));
  const res = response();
  await handler({ headers: sessionHeaders(session), query: { studentID: '7' } }, res);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(res.code, 502);
  assert.deepEqual(res.body, { error: 'platonus_bad_status', platonusStatus: 403, detail: 'schedule_initial', upstreamResponse: 'empty' });
});

test('403 diagnostics classify responses without exposing body or headers', async t => {
  for (const [body, headers, expected] of [
    ['<html>private</html>', {}, 'html'],
    ['<html>private</html>', {'cf-mitigated':'challenge'}, 'challenge'],
    ['{"message":"Нет лицензии","code_modules":["private"]}', {}, 'module_license'],
    ['{"message":"private"}', {}, 'json'],
    ['private', {}, 'text'],
  ]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { status:403, headers }));
    const res = response();
    await handler({ headers:sessionHeaders(session), query:{studentID:'7',week:'15'} }, res);
    assert.deepEqual(res.body, { error:'platonus_bad_status', platonusStatus:403, detail:'schedule_calculate', upstreamResponse:expected });
  }
});

test('an empty initial response for week 15 still requests the actual classes', async t => {
  const data = { ...emptyWeek(), studentID: 7, selectedWeek: 15, defaultSelectedWeek: 15,
    defaultSelectedTerm: 1, timetable: { days: {}, maxPairsCount: 0 } };
  const lesson = { number: 36, subjectName: 'Математика' };
  const timetable = { days: { 2: { lessons: { 36: { lessons: [lesson] } } } } };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { status: 200, text: async () => JSON.stringify(calls.length === 1 ? data : { ...data, timetable }) };
  });
  const res = response();
  await handler({ headers: sessionHeaders(session), query: {} }, res);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /student\/initial\/0\/ru$/);
  assert.match(calls[1].url, /student\/calculate\/7\/ru$/);
  assert.equal(calls[0].body.streamType, 1);
  assert.equal(calls[1].body.week, 15);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.timetable, timetable);
});

test('non-object schedule JSON is rejected without crashing or confirming an empty week', async t => {
  for (const rawText of ['null', '[]', '"schedule"', '42']) {
    t.mock.method(globalThis, 'fetch', async () => ({ status: 200, text: async () => rawText }));
    const res = response();
    await handler({ headers: { ...sessionHeaders(session) }, query: { studentID: 7 } }, res);
    assert.equal(res.code, 502); assert.equal(res.body.error, 'platonus_bad_json');
  }
});

test('an explicit successful empty week is confirmed without another request', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return { status: 200, text: async () => JSON.stringify(emptyWeek()) }; });
  const res = response();
  await handler({ headers: { ...sessionHeaders(session) }, query: { studentID: 7, year: '2026', term: '1', week: '7' } }, res);
  assert.equal(calls, 1); assert.equal(res.code, 200);
  assert.deepEqual(res.body.timetable.days, {});
});

test('malformed schedule objects are rejected on both the initial request and retry', async t => {
  const invalid = [{}, { error: 'upstream_failure' }, { timetable: {} },
    { timetable: { days: [] } }, { timetable: { days: { 1: null } } },
    { timetable: { days: { 1: { lessons: { 1: { lessons: {} } } } } } },
    { ...emptyWeek(), lessonHours: {} },
    { ...emptyWeek(), lessonHours: [{ number: 1, displayNumber: 1, start: null, finish: '09:50' }] },
    { timetable: { days: { 1: { lessons: { 1: { lessons: [null] } } } } } }];
  for (const payload of invalid) for (const retry of [false, true]) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => ({ status: 200,
      text: async () => JSON.stringify(++calls === 1 && retry ? emptyWeek() : payload) }));
    const res = response();
    await handler({ headers: sessionHeaders(session), query: { studentID: '7', ...(retry ? {} : { week: '7' }) } }, res);
    assert.equal(res.code, 502, JSON.stringify({ payload, retry }));
    assert.equal(res.body.error, 'platonus_bad_json');
    assert.equal(calls, retry ? 2 : 1);
  }
});

test('a populated schedule preserves lessons and hour metadata', async t => {
  const data = { ...emptyWeek(), lessonHours: [{ number: 1, displayNumber: 1, start: '08:00:00', finish: '09:50:00' }],
    timetable: { days: { 1: { lessons: { 1: { lessons: [{ number: 1, subjectName: 'Математика', tutorName: null }] } } } } } };
  t.mock.method(globalThis, 'fetch', async () => ({ status: 200, text: async () => JSON.stringify(data) }));
  const res = response();
  await handler({ headers: sessionHeaders(session), query: { studentID: '7' } }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.timetable, data.timetable);
  assert.deepEqual(res.body.lessonHours, data.lessonHours);
});

test('a successful empty retry is confirmed and week zero requests week one', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    calls.push(JSON.parse(options.body));
    return { status: 200, text: async () => JSON.stringify({ ...emptyWeek(), selectedWeek: calls.length === 1 ? 0 : 1 }) };
  });
  const res = response();
  await handler({ headers: { ...sessionHeaders(session) }, query: { studentID: 7 } }, res);
  assert.equal(calls.length, 2); assert.equal(calls[1].week, 1);
  assert.equal(res.code, 200); assert.equal(res.body._debug.retried, true);
});

test('partial default response can recover using the reported active period', async t => {
  const requests = [];
  const data = { ...emptyWeek(), timetable: { days: { 2: { lessons: { 1: { lessons: [{ number: 1, subjectName: 'Математика' }] } } } } } };
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body));
    const payload = requests.length === 1
      ? { selectedStudyYear: '2026', selectedTerm: '1', selectedWeek: '1', defaultSelectedWeek: '7' }
      : data;
    return { status: 200, text: async () => JSON.stringify(payload) };
  });
  const res = response();
  await handler({ headers: sessionHeaders(session), query: { studentID: '7' } }, res);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].week, 7);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.timetable, data.timetable);
});

test('an empty response for a different week is rejected', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ status: 200, text: async () => JSON.stringify(emptyWeek()) }));
  const res = response();
  await handler({ headers: sessionHeaders(session), query: { studentID: '7', week: '8' } }, res);
  assert.equal(res.code, 502);
  assert.equal(res.body.error, 'platonus_schedule_period_mismatch');
});

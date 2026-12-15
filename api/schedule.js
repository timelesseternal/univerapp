// GET /api/schedule?studentID=185082[&year=2026&term=1&week=2]   authentication: HttpOnly session cookie
//
// Platonus запрашивает расписание через POST с телом вида:
//   { studentTypeID, studyYear, term, statusID, disciplineStudyLanguageIds, streamType, week }
// Без явных studyYear/term/week Platonus иногда возвращает "правильную"
// структуру (дни/часы), но с пустыми списками пар — судя по всему, он
// выбирает какую-то неделю по умолчанию, которая не совпадает с реальной
// активной неделей. Поэтому: если параметры не пришли явно от фронта,
// используем initial/0 для текущего студента. Если ответ не подтверждает
// расписание текущей недели, повторяем запрос с явным периодом.
import { getSessionFromRequest, buildPlatonusHeaders } from './_lib/platonus.js';
import { allowGet, queryInteger } from './_lib/request.js';

async function fetchPlatonusSchedule(studentID, session, overrides, initial = false) {
  const body = {
    studentTypeID: 1,
    statusID: 1,
    disciplineStudyLanguageIds: [1, 2, 3],
    streamType: 1,
    ...overrides,
  };

  const resource = initial ? 'initial/0' : `calculate/${encodeURIComponent(studentID)}`;
  const r = await fetch(
    `https://platonus.kstu.kz/rest/schedule/userSchedule/student/${resource}/ru`,
    {
      method: 'POST',
      headers: buildPlatonusHeaders(session),
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify(body),
    }
  );

  const rawText = await r.text();
  return { status: r.status, rawText, headers: r.headers };
}

function upstreamStatusError(reply, detail) {
  const error = { error: 'platonus_bad_status', platonusStatus: reply.status, detail };
  if (reply.status !== 403) return error;

  // Report only fixed categories. The upstream body can contain private data.
  const contentType = reply.headers?.get('content-type') || '';
  const body = reply.rawText.trim();
  if (reply.headers?.get('cf-mitigated') === 'challenge' || reply.headers?.get('x-vercel-mitigated') === 'challenge') {
    return { ...error, upstreamResponse: 'challenge' };
  }
  try {
    const data = JSON.parse(body);
    const license = Array.isArray(data?.code_modules) && /лицензи/i.test(typeof data.message === 'string' ? data.message : '');
    return { ...error, upstreamResponse: license ? 'module_license' : 'json' };
  } catch { /* Some gateways return HTML or plain text. */ }
  const upstreamResponse = !body ? 'empty' : /text\/html/i.test(contentType) || /^<(?:!doctype|html|head|body|title)/i.test(body) ? 'html' : 'text';
  return { ...error, upstreamResponse };
}

function hasAnyLesson(data) {
  const days = (data && data.timetable && data.timetable.days) || {};
  return Object.values(days).some(day => {
    const lessons = (day && day.lessons) || {};
    return Object.values(lessons).some(slot => Array.isArray(slot?.lessons) && slot.lessons.length > 0);
  });
}

// A JSON object alone is not proof of a successfully loaded (possibly empty) week.
function validateSchedule(data) {
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!record(data) || !record(data.timetable) || !record(data.timetable.days)) throw new Error('invalid_schedule');
  if (data.lessonHours !== undefined && !Array.isArray(data.lessonHours)) throw new Error('invalid_schedule');
  for (const hour of data.lessonHours || []) {
    if (!record(hour) || hour.number == null || hour.displayNumber == null
      || typeof hour.start !== 'string' || typeof hour.finish !== 'string'
      || !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(hour.start)
      || !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(hour.finish)) throw new Error('invalid_schedule');
  }
  for (const day of Object.values(data.timetable.days)) {
    if (!record(day) || !record(day.lessons)) throw new Error('invalid_schedule');
    for (const slot of Object.values(day.lessons)) {
      if (!record(slot) || !Array.isArray(slot.lessons)) throw new Error('invalid_schedule');
      for (const lesson of slot.lessons) {
        if (!record(lesson) || lesson.number == null || typeof lesson.subjectName !== 'string'
          || !lesson.subjectName.trim() || (lesson.tutorName != null && typeof lesson.tutorName !== 'string')) {
          throw new Error('invalid_schedule');
        }
      }
    }
  }
  return data;
}

function scheduleTerm(value) {
  return queryInteger(value, 0, 12) || [-1, -2, '-1', '-2'].includes(value);
}

function matchesRequestedPeriod(data, requested) {
  return [['selectedStudyYear', 'studyYear'], ['selectedTerm', 'term'], ['selectedWeek', 'week']]
    .every(([selected, key]) => requested[key] === undefined || data[selected] == null
      || (key === 'term' ? scheduleTerm(data[selected]) : queryInteger(data[selected], 0))
        && Number(data[selected]) === requested[key]);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (!allowGet(req, res)) return;

  const session = getSessionFromRequest(req);
  if (!session) {
    res.status(401).json({ error: 'no_session' });
    return;
  }

  const { studentID, year, term, week } = req.query || {};
  const needsStudentID = [year, term, week].some(value => value !== undefined);
  if ((studentID !== undefined || needsStudentID) && !queryInteger(studentID, 1)) {
    res.status(400).json({ error: 'missing_studentID' });
    return;
  }

  if ((year !== undefined && !queryInteger(year, 1900, 2200))
    || (term !== undefined && !scheduleTerm(term))
    || (week !== undefined && !queryInteger(week, 0, 60))) {
    res.status(400).json({ error: 'invalid_params' });
    return;
  }

  const explicitOverrides = {};
  if (year !== undefined) explicitOverrides.studyYear = Number(year);
  if (term !== undefined) explicitOverrides.term = Number(term);
  if (week !== undefined) explicitOverrides.week = Number(week);
  const hadExplicitParams = Object.keys(explicitOverrides).length > 0;

  let first;
  try {
    first = await fetchPlatonusSchedule(studentID, session, explicitOverrides, !hadExplicitParams);
  } catch (err) {
    res.status(502).json({ error: 'platonus_unreachable' });
    return;
  }

  if (first.status === 401) {
    res.status(401).json({ error: 'session_expired' });
    return;
  }
  if (first.status < 200 || first.status >= 300) {
    res.status(502).json(upstreamStatusError(first, hadExplicitParams ? 'schedule_calculate' : 'schedule_initial'));
    return;
  }

  let firstData, scheduleValid = false;
  try {
    firstData = JSON.parse(first.rawText);
    validateSchedule(firstData);
    scheduleValid = true;
  } catch { /* A reply can contain period metadata without a usable timetable. */ }

  // Если фронт не задавал точные год/семестр/неделю сам, и в первом ответе
  // пар не нашлось — пробуем ещё раз, уже явно указав то, что Platonus сам
  // считает текущим (selectedStudyYear/selectedTerm/selectedWeek).
  if (!hadExplicitParams && (!scheduleValid || !hasAnyLesson(firstData))) {
    const rawSelectedWeek = firstData?.defaultSelectedWeek ?? firstData?.activeWeekNumber ?? firstData?.selectedWeek;
    const studyYear = firstData?.defaultSelectedStudyYear ?? firstData?.selectedStudyYear;
    const term = firstData?.defaultSelectedTerm ?? firstData?.activeTermNumber ?? firstData?.selectedTerm;
    const retryOverrides = {
      studyYear: Number(studyYear),
      term: Number(term),
      // Platonus иногда присылает week: 0, хотя реальная нумерация недель
      // у него с 1 — такой недели просто не существует, и запрос с ней
      // тоже возвращает пустые пары. Подстраховываемся: 0 трактуем как 1.
      week: Math.max(1, Number(rawSelectedWeek)),
    };
    const hasRetryValues =
      queryInteger(studyYear, 1900, 2200) && scheduleTerm(term) && queryInteger(rawSelectedWeek, 0, 60);

    const retryStudentID = firstData?.studentID ?? studentID;
    if (hasRetryValues && queryInteger(retryStudentID, 1)) {
      let second;
      try {
        second = await fetchPlatonusSchedule(retryStudentID, session, retryOverrides);
      } catch (err) {
        // An unconfirmed empty response must not replace a saved week.
        res.status(502).json({ error: 'platonus_unreachable' });
        return;
      }
      if (second.status === 401) {
        res.status(401).json({ error: 'session_expired' });
        return;
      }
      if (second.status < 200 || second.status >= 300) {
        res.status(502).json(upstreamStatusError(second, 'schedule_calculate'));
        return;
      }
      let secondData;
      try {
        secondData = validateSchedule(JSON.parse(second.rawText));
      } catch {
        res.status(502).json({ error: 'platonus_bad_json' });
        return;
      }
      if (!matchesRequestedPeriod(secondData, retryOverrides)) {
        res.status(502).json({ error: 'platonus_schedule_period_mismatch' });
        return;
      }
      secondData.selectedStudyYear ??= retryOverrides.studyYear;
      secondData.selectedTerm ??= retryOverrides.term;
      secondData.selectedWeek ??= retryOverrides.week;
      secondData.studentID ??= retryStudentID;
      // calculate can omit the selectors and the dates supplied by initial.
      for (const key of ['studyYearList', 'studyYearTermMap']) secondData[key] ??= firstData[key];
      if (Number(firstData.selectedStudyYear) === retryOverrides.studyYear) {
        secondData.termList ??= firstData.termList;
        if (Number(firstData.selectedTerm) === retryOverrides.term) {
          for (const key of ['weekList', 'startSemesterPeriod', 'finishSemesterPeriod']) secondData[key] ??= firstData[key];
        }
      }
      secondData._debug = { retried: true, retryOverrides, rawSelectedWeek, secondHasLessons: hasAnyLesson(secondData) };
      res.status(200).json(secondData);
      return;
    }

    res.status(502).json({ error: scheduleValid ? 'platonus_schedule_period_unavailable' : 'platonus_bad_json' });
    return;
  } else {
    if (!scheduleValid) { res.status(502).json({ error: 'platonus_bad_json' }); return; }
    if (!matchesRequestedPeriod(firstData, explicitOverrides)) {
      res.status(502).json({ error: 'platonus_schedule_period_mismatch' });
      return;
    }
    firstData._debug = {
      retried: false,
      reasonNotRetried: hadExplicitParams ? 'explicit_params_provided' : 'first_call_had_lessons',
      metaSelected: {
        studyYear: firstData.selectedStudyYear,
        term: firstData.selectedTerm,
        week: firstData.selectedWeek,
      },
    };
  }

  res.status(200).json(firstData);
}

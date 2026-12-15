if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./assets/js/sw.js', { scope: '/' }).catch(err => console.log('SW error', err));
    }, { once: true });
  }

  const tg = window.Telegram?.WebApp?.initData ? window.Telegram.WebApp : null;

  // Панель управления Telegram в fullscreen-режиме (кнопка «Закрыть»,
  // шеврон для сворачивания, «•••») рисуется самим Telegram поверх
  // WebView и занимает собственную высоту, не входящую в обычные
  // safe-area инсеты устройства. Telegram сообщает эту высоту через
  // tg.safeAreaInset / tg.contentSafeAreaInset — прокидываем их в CSS
  // переменные, которые уже используются в отступах сверху.
  function applyTelegramSafeAreaInsets() {
    if (!tg) return;
    const safeTop = (tg.safeAreaInset && tg.safeAreaInset.top) || 0;
    const contentTop = (tg.contentSafeAreaInset && tg.contentSafeAreaInset.top) || 0;
    document.documentElement.style.setProperty('--tg-safe-area-top', safeTop + 'px');
    document.documentElement.style.setProperty('--tg-content-safe-area-top', contentTop + 'px');
  }

  if (tg) {
    tg.ready();
    tg.expand();
    // Иначе на некоторых устройствах свайп вниз по списку Telegram
    // распознаёт как жест "закрыть приложение" вместо прокрутки —
    // особенно заметно, когда контента больше, чем помещается на экране.
    if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
    tg.onEvent('themeChanged', window.syncAppearanceFromSystem);
    tg.onEvent('viewportChanged', () => tg.expand());

    applyTelegramSafeAreaInsets();
    tg.onEvent('safeAreaChanged', applyTelegramSafeAreaInsets);
    tg.onEvent('contentSafeAreaChanged', applyTelegramSafeAreaInsets);
  }

  function haptic(style) {
    if (tg && tg.HapticFeedback && tg.HapticFeedback.impactOccurred) {
      try { tg.HapticFeedback.impactOccurred(style || 'light'); } catch (e) { /* ignore */ }
    }
  }

  // ==================================================================
  // ============ ПЕРСИСТЕНТНОЕ ХРАНИЛИЩЕ (Telegram CloudStorage) ============
  // ==================================================================
  // CloudStorage переживает очистку кэша WebView и синхронизируется с аккаунтом
  // Telegram пользователя — в отличие от localStorage, который в некоторых
  // сценариях (особенно на iOS) может быть очищен системой. Вне Telegram
  // (например, при локальной разработке в обычном браузере) используем
  // localStorage как фолбэк.
  // Скрипт telegram-web-app.js создаёт window.Telegram.WebApp и в обычном
  // браузере, но CloudStorage там не работает (бросает ошибку или молчит).
  // Поэтому используем его только внутри настоящего Telegram (есть initData
  // и версия 6.9+), а везде остальное — localStorage.
  function useCloudStorage() {
    return !!(tg && tg.CloudStorage && tg.initData
      && tg.isVersionAtLeast && tg.isVersionAtLeast('6.9'));
  }
  function lsSafe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }
  // Mirror display data only; passwords and authentication tokens never go to CloudStorage.
  // Namespace by Telegram user so a shared WebView cannot reuse another user's cache.
  function localCacheKey(key) {
    const userID = tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id;
    return `univer_cache_${userID || 'browser'}_${key}`;
  }
  function isDisplayCache(key) {
    return key === 'platonus_student' || key.endsWith('_cache') || key.startsWith('platonus_week_');
  }
  function csGetMany(keys) {
    const values = {};
    const missing = [];
    keys.forEach(key => {
      const local = isDisplayCache(key)
        ? lsSafe(() => localStorage.getItem(localCacheKey(key)), null) : null;
      if (local !== null) values[key] = local;
      else missing.push(key);
    });
    if (!missing.length) return Promise.resolve(values);
    if (!useCloudStorage()) {
      missing.forEach(key => { values[key] = lsSafe(() => localStorage.getItem(key), null); });
      return Promise.resolve(values);
    }
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(values), 5000);
      try {
        tg.CloudStorage.getItems(missing, (err, result) => {
          clearTimeout(timer);
          if (!err && result) missing.forEach(key => {
            values[key] = result[key] || null;
            if (values[key] && isDisplayCache(key)) {
              lsSafe(() => localStorage.setItem(localCacheKey(key), values[key]));
            }
          });
          resolve(values);
        });
      } catch (e) { clearTimeout(timer); resolve(values); }
    });
  }
  function csGet(key) {
    return csGetMany([key]).then(values => values[key] || null);
  }
  function csSet(key, value) {
    if (isDisplayCache(key)) lsSafe(() => localStorage.setItem(localCacheKey(key), value));
    return new Promise((resolve) => {
      if (useCloudStorage()) {
        // Large journals and schedules still persist locally above.
        if (value.length > 4096) { resolve(); return; }
        const timer = setTimeout(resolve, 5000);
        try {
          tg.CloudStorage.setItem(key, value, () => { clearTimeout(timer); resolve(); });
          return;
        } catch (e) { clearTimeout(timer); }
        resolve();
        return;
      }
      lsSafe(() => localStorage.setItem(key, value));
      resolve();
    });
  }
  function csRemove(key) {
    lsSafe(() => localStorage.removeItem(key));
    lsSafe(() => localStorage.removeItem(localCacheKey(key)));
    return new Promise((resolve) => {
      if (useCloudStorage()) {
        const timer = setTimeout(resolve, 5000);
        try {
          tg.CloudStorage.removeItem(key, () => { clearTimeout(timer); resolve(); });
          return;
        } catch (e) { clearTimeout(timer); }
        resolve();
        return;
      }
      lsSafe(() => localStorage.removeItem(key));
      resolve();
    });
  }

  // ==================================================================
  // ============ PLATONUS AUTH + LIVE DATA ============
  // ==================================================================

  const API_BASE = ''; // тот же origin, что и эта страница после деплоя на Vercel

  let platonusSession = null;   // заполняется асинхронно в DOMContentLoaded из CloudStorage
  let platonusStudent = null;   // заполняется асинхронно в DOMContentLoaded из CloudStorage
  let liveScheduleWeekInfo = null;
  let liveJournalData = null;
  let gradesLoadFailed = false;
  let liveUmkdData = null;
  let umkdLoadFailed = false;
  let scheduleLoadFailed = false;  // не удалось загрузить расписание
  let scheduleLoadError = null;
  let userNavigatedWeek = false;   // пользователь уже листал недели стрелками
  let liveLoadInFlight = false;    // идёт загрузка свежих данных
  let authGeneration = 0;
  let authStorageWork = Promise.resolve();
  let persistLogin = true;
  let loginNetworkWork = Promise.resolve();
  function ensureAuthGeneration(generation) {
    if (generation !== authGeneration) throw new Error('session_changed');
  }

  // ==================================================================
  // ============ КЭШ РАСПИСАНИЯ ПО НЕДЕЛЯМ ============
  // ==================================================================
  // Раньше каждое нажатие стрелки ←/→ недели заново шло в Platonus и
  // ждало ответ — отсюда тормоза при перелистывании. Теперь: если неделя
  // уже когда-либо открывалась (в этой сессии или в прошлый визит —
  // CloudStorage), показываем её МГНОВЕННО из кэша, а свежие данные всё
  // равно тихо подгружаем в фоне и подменяем экран, если пользователь
  // всё ещё смотрит именно эту неделю.
  const weekScheduleCache = {}; // in-memory: weekKey -> { schedule, lessonTimes, weekInfo }

  function normWeekInfo(w) {
    if (!w) return w;
    const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : v; };
    return { studyYear: n(w.studyYear), term: n(w.term), week: n(w.week) };
  }

  function weekCacheKey(studyYear, term, week) {
    const sid = (platonusStudent && platonusStudent.studentID) || 'anon';
    return `${sid}-${studyYear}-${term}-${week}`;
  }

  function cacheWeekEntry(entry) {
    if (!entry || !entry.weekInfo) return;
    entry.cachedAt = Date.now();
    window.unilinkStudy?.bind(platonusStudent, localCacheKey('academic'));
    window.unilinkStudy?.schedule(entry);
    const key = weekCacheKey(entry.weekInfo.studyYear, entry.weekInfo.term, entry.weekInfo.week);
    weekScheduleCache[key] = entry;
    window.UniverWrapped?.capture({ student: platonusStudent, period: entry.weekInfo, entry });

    // Если это «настоящая текущая» неделя, держим её снимок актуальным.
    // Иначе список пар показывал одно, а плашка «идёт пара / без пар» — другое.
    const ew = normWeekInfo(entry.weekInfo);
    if (trueCurrentWeekInfo
      && ew.studyYear === trueCurrentWeekInfo.studyYear
      && ew.term === trueCurrentWeekInfo.term
      && ew.week === trueCurrentWeekInfo.week) {
      scheduleLoadFailed = false;
      scheduleLoadError = null;
      trueCurrentSchedule = entry.schedule;
      trueCurrentLessonTimes = entry.lessonTimes;
      updateStatusBarAndLive();
    }

    // Persist confirmed empty weeks too: cancelled lessons must replace old ones.
    csSet(`platonus_week_${key}`, JSON.stringify(entry)).catch(() => {
      // не критично — просто не сохранится между визитами, в памяти всё равно есть
    });
  }

  async function loadPersistedWeekEntry(key) {
    try {
      const raw = await csGet(`platonus_week_${key}`);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
      const time = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
      const lesson = value => object(value) && typeof value['пара'] === 'string' && typeof value.sub === 'string'
        && (value.type === undefined || [0, 1, 2].includes(value.type))
        && ['teacher', 'room', 'building', 'subjectTitle', 'lessonType'].every(key => value[key] === undefined || typeof value[key] === 'string');
      if (!entry || !entry.schedule || typeof entry.schedule !== 'object' || Array.isArray(entry.schedule)
        || !object(entry.lessonTimes) || !object(entry.weekInfo)
        || Object.values(entry.schedule).some(day => !Array.isArray(day) || !day.every(lesson))
        || Object.values(entry.lessonTimes).some(slot => !object(slot) || !time(slot.start) || !time(slot.end))
        || weekCacheKey(entry.weekInfo.studyYear, entry.weekInfo.term, entry.weekInfo.week) !== key) return null;
      return entry;
    } catch (e) {
      return null;
    }
  }

  function applyWeekCacheEntry(entry) {
    weekScheduleCache[weekCacheKey(entry.weekInfo.studyYear, entry.weekInfo.term, entry.weekInfo.week)] = entry;
    SCHEDULE = entry.schedule;
    LESSON_TIMES = entry.lessonTimes;
    browsedWeekInfo = normWeekInfo(entry.weekInfo);
    if (userNavigatedWeek) return; // Browsing an archive must not switch the journal or course materials.
    liveScheduleWeekInfo = {
      selectedTerm: entry.weekInfo.term,
      selectedStudyYear: entry.weekInfo.studyYear,
      selectedWeek: entry.weekInfo.week,
    };
  }

  // Чисто парсинг ответа Platonus в { schedule, lessonTimes, weekInfo },
  // без побочных эффектов — можно безопасно вызывать в фоне, не трогая то,
  // что сейчас показано на экране.
  //
  // hadExplicitOverride: true, если мы САМИ явно запросили конкретные
  // year/term/week (навигация стрелками). В этом случае Platonus корректно
  // отражает запрошенное в selectedWeek — ему и доверяем.
  // Если же запрос был БЕЗ явных параметров (первая загрузка при открытии
  // приложения), Platonus иногда возвращает в selectedWeek что-то вроде
  // заглушки (например "1"), не совпадающую с реальной текущей неделей —
  // тогда надёжнее defaultSelectedWeek/activeWeekNumber, которые не зависят
  // от того, что было запрошено, и всегда указывают на настоящую текущую
  // учебную неделю.
  function buildScheduleEntryFromPlatonus(data, hadExplicitOverride, requested) {
    const lessonHourByNumber = {};
    (data.lessonHours || []).forEach(lh => { lessonHourByNumber[lh.number] = lh; });

    const lessonTimes = {};
    (data.lessonHours || []).forEach(lh => {
      lessonTimes[String(lh.displayNumber)] = {
        start: lh.start.slice(0, 5),
        end: lh.finish.slice(0, 5),
      };
    });

    const schedule = {};
    const days = (data.timetable && data.timetable.days) || {};
    Object.keys(days).forEach(dayKey => {
      const dayName = PLT_DAY_NAMES[dayKey];
      if (!dayName) return;
      const lessonsForDay = [];
      const lessonsObj = days[dayKey].lessons || {};
      Object.keys(lessonsObj).forEach(hourNumber => {
        const slot = lessonsObj[hourNumber];
        (slot.lessons || []).forEach(lesson => {
          const hourInfo = lessonHourByNumber[lesson.number];
          const displayNumber = hourInfo ? hourInfo.displayNumber : lesson.number;
          const typeLabel = PLT_GROUP_TYPE_LABEL[lesson.groupTypeShortName] || lesson.groupTypeFullName || '';
          // Числитель/знаменатель у Platonus и в этом приложении считаются
          // в обратном порядке, поэтому 1 и 2 намеренно меняются местами.
          // 0 ("каждую неделю") остаётся без изменений.
          const rawWeekNumber = lesson.weekNumber || 0;
          const normalizedWeekType =
            rawWeekNumber === 1 ? 2 :
            rawWeekNumber === 2 ? 1 :
            rawWeekNumber;
          lessonsForDay.push({
            'пара': String(displayNumber),
            'sub': `${lesson.subjectName}${typeLabel ? ' (' + typeLabel + ')' : ''}`,
            subjectTitle: lesson.subjectName || '',
            lessonType: typeLabel,
            'teacher': (lesson.tutorName || '').trim(),
            'room': `${lesson.auditory || ''}`.trim(),
            'building': `${lesson.building || ''}`.trim(),
            'type': normalizedWeekType,
          });
        });
      });
      schedule[dayName] = lessonsForDay;
    });

    let resolvedWeek;
    let resolvedTerm;
    if (hadExplicitOverride) {
      resolvedWeek = (data.selectedWeek !== undefined && data.selectedWeek !== null) ? data.selectedWeek : data.defaultSelectedWeek;
      resolvedTerm = (data.selectedTerm !== undefined && data.selectedTerm !== null) ? data.selectedTerm : data.defaultSelectedTerm;
    } else {
      resolvedWeek = [data.defaultSelectedWeek, data.activeWeekNumber, data.selectedWeek]
        .find(value => Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= 60);
      resolvedTerm = (data.defaultSelectedTerm !== undefined && data.defaultSelectedTerm !== null)
        ? data.defaultSelectedTerm
        : ((data.activeTermNumber !== undefined && data.activeTermNumber !== null) ? data.activeTermNumber : data.selectedTerm);
    }

    // Строка "5" + 1 в JS даёт "51", а не 6 — поэтому всё приводим к числам.
    const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : v; };
    let weekInfo = {
      studyYear: toNum(hadExplicitOverride ? data.selectedStudyYear : data.defaultSelectedStudyYear ?? data.selectedStudyYear),
      term: toNum(resolvedTerm),
      week: toNum(resolvedWeek),
    };
    // Если мы сами явно запросили неделю, ключом кэша и подписью недели
    // служит именно запрошенная, а не то, что вернул Platonus.
    if (requested) {
      weekInfo = {
        studyYear: toNum(requested.studyYear),
        term: toNum(requested.term),
        week: toNum(requested.week),
      };
    }
    if (!Number.isSafeInteger(weekInfo.studyYear) || weekInfo.studyYear < 1900 || weekInfo.studyYear > 2200
      || !Number.isSafeInteger(weekInfo.term) || weekInfo.term < -2 || weekInfo.term > 12
      || !Number.isSafeInteger(weekInfo.week) || weekInfo.week < 1 || weekInfo.week > 60) {
      throw new Error('schedule_period_unavailable');
    }

    const weeks = window.unilinkScheduleDates?.weekNumbers?.(data.weekList);
    return { schedule, lessonTimes, weekInfo, weeks, semesterStart: data.startSemesterPeriod, semesterEnd: data.finishSemesterPeriod };
  }

  // One request per account/week, shared by navigation and background warming.
  const weekScheduleRequests = new Map();
  function requestWeekEntry(studyYear, term, week) {
    const generation = authGeneration;
    const studentID = platonusStudent.studentID;
    const key = `${generation}-${studentID}-${studyYear}-${term}-${week}`;
    if (weekScheduleRequests.has(key)) return weekScheduleRequests.get(key);
    const work = (async () => {
      const data = await platonusFetch(
        `/api/schedule?studentID=${studentID}&year=${studyYear}&term=${term}&week=${week}`
      );
      if (generation !== authGeneration || studentID !== platonusStudent?.studentID) throw new Error('session_changed');
      return buildScheduleEntryFromPlatonus(data, true, {studyYear, term, week});
    })().finally(() => weekScheduleRequests.delete(key));
    weekScheduleRequests.set(key, work);
    return work;
  }

  function startPastWeekPrefetch() {
    if (!window.unilinkSchedulePrefetch || !platonusSession || !platonusStudent?.studentID || !trueCurrentWeekInfo) return;
    const generation = authGeneration, studentID = platonusStudent.studentID;
    const {studyYear, term, week} = normWeekInfo(trueCurrentWeekInfo);
    const isCurrent = () => generation === authGeneration && studentID === platonusStudent?.studentID
      && !!platonusSession && trueCurrentWeekInfo?.studyYear === studyYear
      && trueCurrentWeekInfo?.term === term && trueCurrentWeekInfo?.week === week;
    window.unilinkSchedulePrefetch.start({
      key: `${generation}-${studentID}-${studyYear}-${term}-${week}`,
      currentWeek: Math.min(week, MAX_TERM_WEEKS + 1), isCurrent,
      canRun: () => !offlineStudyMode && !weekStepBusy && !liveLoadInFlight,
      async loadCached(previousWeek) {
        const key = weekCacheKey(studyYear, term, previousWeek);
        const entry = weekScheduleCache[key] || await loadPersistedWeekEntry(key);
        if (!isCurrent()) return false;
        if (entry) weekScheduleCache[key] = entry;
        return !!entry;
      },
      async loadWeek(previousWeek) {
        const entry = await requestWeekEntry(studyYear, term, previousWeek);
        if (isCurrent()) cacheWeekEntry(entry);
      },
    });
  }

  // ==================================================================
  // ============ КЭШ ДАННЫХ (stale-while-revalidate) ============
  // ==================================================================
  // Расписание/оценки/УМКД кладём в то же CloudStorage, что и сессию.
  // При открытии приложения сразу рисуем то, что есть в кэше (без пустого
  // экрана/спиннера), а запрос к Platonus всё равно уходит в фоне — как
  // только пришёл свежий ответ, тихо перерисовываем поверх. Так открытие
  // ощущается мгновенным, но данные не залипают надолго устаревшими.
  const META_CACHE_KEY = 'platonus_meta_cache';
  const JOURNAL_CACHE_KEY = 'platonus_journal_cache';
  const UMKD_CACHE_KEY = 'platonus_umkd_cache';
  let offlineStudyMode = false;

  async function loadCachedStudentData() {
    const values = await csGetMany([META_CACHE_KEY, JOURNAL_CACHE_KEY, UMKD_CACHE_KEY]);
    const metaRaw = values[META_CACHE_KEY];
    const journalRaw = values[JOURNAL_CACHE_KEY];
    const umkdRaw = values[UMKD_CACHE_KEY];

    let meta = null;
    if (metaRaw) {
      try { meta = JSON.parse(metaRaw); } catch (e) { meta = null; }
    }
    if (!meta) return null;

    // Если кэш сохранён до начала этой календарной недели, он мог остаться
    // от прошлой учебной недели — не показываем его как «текущую».
    const weekStartMs = (() => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      return d.getTime();
    })();
    meta.browsedWeekInfo = normWeekInfo(meta.browsedWeekInfo);
    meta.trueCurrentWeekInfo = normWeekInfo(meta.trueCurrentWeekInfo);
    if (navigator.onLine !== false && (!meta.cachedAt || meta.cachedAt < weekStartMs)) {
      meta.browsedWeekInfo = null;
      meta.trueCurrentWeekInfo = null;
    }

    let journal = null;
    if (journalRaw) {
      try { journal = JSON.parse(journalRaw); } catch (e) { journal = null; }
    }

    let umkd = null;
    if (umkdRaw) {
      try { umkd = JSON.parse(umkdRaw); } catch (e) { umkd = null; }
    }

    // Само расписание не дублируем в этом блоке — оно уже лежит отдельными
    // маленькими ключами в по-недельном кэше (platonus_week_<year>-<term>-<week>),
    // просто достаём нужные недели оттуда.
    let scheduleEntry = null;
    let trueCurrentEntry = null;
    if (meta.browsedWeekInfo) {
      const key = weekCacheKey(meta.browsedWeekInfo.studyYear, meta.browsedWeekInfo.term, meta.browsedWeekInfo.week);
      scheduleEntry = weekScheduleCache[key] || await loadPersistedWeekEntry(key);
      if (scheduleEntry) weekScheduleCache[key] = scheduleEntry;
    }
    if (meta.trueCurrentWeekInfo) {
      const key = weekCacheKey(meta.trueCurrentWeekInfo.studyYear, meta.trueCurrentWeekInfo.term, meta.trueCurrentWeekInfo.week);
      trueCurrentEntry = weekScheduleCache[key] || await loadPersistedWeekEntry(key);
    }

    return { meta, journal, umkd, scheduleEntry, trueCurrentEntry };
  }

  function applyCachedStudentData(cache) {
    if (!cache || !cache.meta) return;
    const meta = cache.meta;
    if (meta.gradingPeriods) window.unilinkScheduleDates?.setTerms(meta.gradingPeriods);
    if (meta.schedulePeriods) window.unilinkScheduleDates?.setPeriods?.({studyYearTermMap:meta.schedulePeriods});

    if (meta.student) platonusStudent = meta.student;

    if (cache.journal !== undefined) liveJournalData = cache.journal;
    if (liveJournalData?.length && Array.isArray(meta.journalPeriod) && meta.journalPeriod.length === 2
      && meta.journalPeriod.every(Number.isInteger)) {
      journalSnapshot = { key: `${authGeneration}-${platonusStudent?.studentID}-${meta.journalPeriod.join('-')}`, at: meta.journalAt || 0, restored: true };
    }
    if (cache.umkd !== undefined) liveUmkdData = cache.umkd;

    const savedWeek = cache.trueCurrentEntry || cache.scheduleEntry;
    if (savedWeek) {
      applyWeekCacheEntry(savedWeek);
      const key = weekCacheKey(browsedWeekInfo.studyYear, browsedWeekInfo.term, browsedWeekInfo.week);
      weekScheduleCache[key] = savedWeek;
    }
    if (meta.scheduleWeekInfo) liveScheduleWeekInfo = meta.scheduleWeekInfo;
    if (cache.trueCurrentEntry) {
      trueCurrentWeekInfo = normWeekInfo(cache.trueCurrentEntry.weekInfo);
      trueCurrentSchedule = cache.trueCurrentEntry.schedule;
      trueCurrentLessonTimes = cache.trueCurrentEntry.lessonTimes;
      const key = weekCacheKey(trueCurrentWeekInfo.studyYear, trueCurrentWeekInfo.term, trueCurrentWeekInfo.week);
      weekScheduleCache[key] = cache.trueCurrentEntry;
    }

    updateWeekStepperUI();
  }

  async function saveCachedStudentData() {
    if (!platonusSession || offlineStudyMode) return;
    window.unilinkStudy?.bind(platonusStudent, localCacheKey('academic'));
    const current = trueCurrentWeekInfo || (!userNavigatedWeek && browsedWeekInfo);
    const savedWeek = current && weekScheduleCache[weekCacheKey(current.studyYear, current.term, current.week)];
    window.unilinkStudy?.save({student:platonusStudent,scheduleEntry:savedWeek,exams:EXAMS_SCHEDULE,examsAt:examsUpdatedAt});
    const generation = authGeneration;
    // Разбито на несколько маленьких ключей вместо одного большого блока:
    // у Telegram CloudStorage жёсткий лимит в 4096 символов на значение,
    // а расписание+журнал+УМКД+дубликат "истинной текущей" недели в одном
    // JSON легко превышали этот лимит — csSet тихо падал, и кэш никогда
    // не сохранялся. Расписание отдельно уже кэшируется по неделям через
    // cacheWeekEntry(), поэтому здесь его не дублируем.
    const metaPayload = {
      student: platonusStudent,
      scheduleWeekInfo: liveScheduleWeekInfo,
      browsedWeekInfo: current || null,
      schedulePeriods: window.unilinkScheduleDates?.periods?.(),
      trueCurrentWeekInfo: trueCurrentWeekInfo,
      journalPeriod: journalSnapshot && liveJournalData?.length ? journalSnapshot.key.split('-').slice(-2).map(Number) : null,
      journalAt: journalSnapshot?.dataAt ?? journalSnapshot?.at,
      cachedAt: Date.now(),
      gradingPeriods: window.unilinkScheduleDates?.gradingPeriods?.(),
    };

    try {
      await csSet(META_CACHE_KEY, JSON.stringify(metaPayload));
    } catch (e) {
      // не критично — просто не закэшируется в этот раз, попробуем в следующий
    }
    if (generation !== authGeneration) return;
    try {
      await csSet(JOURNAL_CACHE_KEY, JSON.stringify(liveJournalData ?? null));
    } catch (e) {
      // не критично
    }
    if (generation !== authGeneration) return;
    try {
      await csSet(UMKD_CACHE_KEY, JSON.stringify(liveUmkdData ?? null));
    } catch (e) {
      // не критично
    }
  }

  let loginHideTimer = null;
  function finishBootScreen(openApplication) {
    if (window.unilinkBoot) window.unilinkBoot.finish(openApplication);
    else document.documentElement?.classList.remove('app-booting');
  }
  function showLoginOverlay(show) {
    const el = document.getElementById('loginOverlay');
    clearTimeout(loginHideTimer);
    loginHideTimer = null;
    document.body.classList.toggle('login-screen', show);
    el.setAttribute('aria-hidden', String(!show));
    if (show) {
      el.style.display = 'flex';
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
      loginHideTimer = setTimeout(() => {
        if (el.classList.contains('hidden')) el.style.display = 'none';
        loginHideTimer = null;
      }, 260);
      requestAnimationFrame(() => {
        initIndicatorsNoAnim();
        initTabIndicatorNoAnim();
        if (!document.body.classList.contains('login-screen')) loadWeather();
      });
    }
    finishBootScreen(!show);
  }

  function setLoginError(msg) {
    const el = document.getElementById('loginError');
    if (!msg) {
      el.classList.remove('visible');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.add('visible');
  }

  function setLoginRestoreState(state) {
    document.getElementById('loginFormFields').hidden = !!state;
    document.getElementById('loginRestoreStatus').hidden = !state;
    document.getElementById('loginRestoreRetry').hidden = state !== 'retry';
    const message = document.getElementById('loginRestoreMessage');
    if (state === 'retry') {
      message.textContent = 'Не удалось проверить сохранённый вход. Проверь подключение и повтори.';
      finishBootScreen(false);
    }
    else message.innerHTML = state ? loadingHtml('Восстановление входа') : '';
  }

  const EYE_ICON_OPEN = '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>';
  const EYE_ICON_CLOSED = '<path d="m3 3 18 18M9.5 5.3A11 11 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.7M6 6.5A20 20 0 0 0 2 12s3.5 7 10 7a12 12 0 0 0 5-1.1M10 10a3 3 0 0 0 4 4"/>';

  function togglePasswordVisibility() {
    haptic('light');
    const input = document.getElementById('passwordInput');
    const btn = document.getElementById('passwordToggleBtn');
    const icon = document.getElementById('passwordEyeIcon');
    const nowVisible = input.type === 'password';
    input.type = nowVisible ? 'text' : 'password';
    icon.innerHTML = nowVisible ? EYE_ICON_CLOSED : EYE_ICON_OPEN;
    btn.classList.toggle('visible', nowVisible);
    btn.setAttribute('aria-label', nowVisible ? 'Скрыть пароль' : 'Показать пароль');
  }

  async function submitLogin() {
    const login = document.getElementById('loginInput').value.trim();
    const password = document.getElementById('passwordInput').value;
    const shouldRemember = document.getElementById('rememberLoginInput')?.checked ?? true;
    const btn = document.getElementById('loginSubmitBtn');
    if (btn.disabled) return;
    const generation = authGeneration;
    let loginCompleted = false;
    setLoginError(null);

    if (!login || !password) {
      setLoginError('Введите логин и пароль.');
      return;
    }

    btn.disabled = true;
    btn.innerHTML = loadingHtml('Вход в аккаунт', true);

    try {
      await authStorageWork;
      if (generation !== authGeneration) return;
      const device=window.unilinkDeviceSession;
      let rememberedDevice=null;
      if(shouldRemember && device){
        try{
          rememberedDevice=await device.prepare();
        }catch{ /* Remembering is optional; storage failures must not block login. */ }
      }
      if (generation !== authGeneration) return;
      const network = fetch(`${API_BASE}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login, password, remember: shouldRemember,
          ...(rememberedDevice?{devicePublicKey:rememberedDevice.publicKey}:{}) }),
        credentials: 'same-origin',
        signal: AbortSignal.timeout(35000),
      });
      loginNetworkWork = network.catch(() => null);
      const resp = await network;
      const data = await resp.json();
      if (generation !== authGeneration) return;

      if (!resp.ok || !data.ok) {
        if (data.error === 'invalid_credentials') {
          setLoginError('Неверный логин или пароль.');
        } else if (data.error === 'login_rate_limit') {
          setLoginError('Слишком много попыток входа. Попробуйте через несколько минут.');
        } else if (data.error === 'platonus_unreachable') {
          setLoginError('Platonus сейчас недоступен. Попробуйте позже.');
        } else {
          setLoginError('Не удалось войти. Попробуйте ещё раз.');
        }
        btn.disabled = false;
        btn.textContent = 'Войти';
        return;
      }

      const deviceWrite=rememberedDevice?rememberedDevice.save(data.deviceSession):device?.clear();
      if(deviceWrite){
        authStorageWork=Promise.all([authStorageWork,deviceWrite]);
        try{await deviceWrite;}catch{
          // A failed optional device write must not block the next explicit login.
          authStorageWork=authStorageWork.catch(()=>{});
        }
      }
      if (generation !== authGeneration) return;
      authGeneration++;
      loginCompleted = true;
      lsSafe(() => localStorage.removeItem(localCacheKey('signed_out')));
      platonusSession = 'cookie';
      persistLogin = shouldRemember;
      authStorageWork = Promise.all([
        csSet('platonus_remember', shouldRemember ? '1' : '0'),
        ...['platonus_session', 'platonus_login', 'platonus_password'].map(csRemove),
      ]);
      document.getElementById('passwordInput').value = '';

      showLoginOverlay(false);
      offlineStudyMode = false;
      window.unilinkStudy?.offline(false);
      loadLiveStudentData(); // грузим в фоне, экран не блокируем
      window.univerChat?.onLogin?.();
    } catch (err) {
      if (generation === authGeneration) setLoginError('Ошибка сети. Проверьте подключение и попробуйте снова.');
    } finally {
      if (generation === authGeneration || (loginCompleted && generation + 1 === authGeneration)) {
        btn.disabled = false;
        btn.textContent = 'Войти';
      }
    }
  }

  // Спрашиваем подтверждение перед выходом — используем нативный диалог
  // Telegram (выглядит как системный, а не как обычный alert), а вне
  // Telegram (или если showConfirm недоступен) — обычный confirm().
  function confirmLogout() {
    haptic('light');
    const dialog = document.getElementById('logoutDialog');
    if (!dialog.open) dialog.showModal();
  }
  function closeLogoutConfirmation(confirmed = false) {
    const dialog = document.getElementById('logoutDialog');
    if (!confirmed && window.unilinkMotion) window.unilinkMotion.closeDialog(dialog);
    else dialog.close();
    if (confirmed) logout();
  }

  function logout(forget = true) {
    haptic('medium');
    offlineStudyMode = false;
    window.unilinkStudy?.bind(platonusStudent, localCacheKey('academic'));
    window.unilinkStudy?.reset(forget);
    // An offline DELETE cannot clear an HttpOnly cookie. Remember the explicit
    // sign-out locally so a later launch cannot silently reuse that cookie.
    if (forget) lsSafe(() => localStorage.setItem(localCacheKey('signed_out'), '1'));
    authGeneration++;
    window.unilinkSchedulePrefetch?.stop();
    reloginInFlight = null;
    const keys = forget ? ['platonus_session', 'platonus_student', 'platonus_login', 'platonus_password',
      META_CACHE_KEY, JOURNAL_CACHE_KEY, UMKD_CACHE_KEY] : [];
    // Clear display data immediately; finish earlier credential writes before deletion.
    keys.forEach(key => {
      lsSafe(() => localStorage.removeItem(localCacheKey(key)));
      if (!useCloudStorage()) lsSafe(() => localStorage.removeItem(key));
    });
    const chatLogout = window.univerChat ? window.univerChat.logout() : Promise.resolve();
    window.univerAcademic?.reset();
    authStorageWork = Promise.all([
      authStorageWork.catch(() => {}).then(() => Promise.all(keys.map(csRemove))), chatLogout,
      forget ? window.unilinkDeviceSession?.clear().catch(()=>{}) : Promise.resolve(),
      loginNetworkWork.then(() => fetch(`${API_BASE}/api/session`, {
        method: 'DELETE', credentials: 'same-origin', signal: AbortSignal.timeout(20000),
      })).catch(() => {}),
    ]);
    platonusSession = null;
    platonusStudent = null;
    liveJournalData = null;
    journalSnapshot = null;
    manualJournalPeriod = null;
    journalLoadError = null;
    window.unilinkGradeDetails?.reset();
    window.unilinkScheduleDates?.reset();
    gradesLoadFailed = false;
    liveUmkdData = null;
    umkdLoadFailed = false;
    EXAMS_SCHEDULE = null;
    examsLoadFailed = false;
    examsUpdatedAt = 0;
    examsRetryAt = 0;
    browsedWeekInfo = null;
    trueCurrentWeekInfo = null;
    trueCurrentSchedule = {};
    trueCurrentLessonTimes = {};
    SCHEDULE = {};
    LESSON_TIMES = {};
    liveScheduleWeekInfo = null;
    userNavigatedWeek = false;
    scheduleLoadFailed = false;
    liveLoadInFlight = false;
    weekStepBusy = false;
    const filter = document.getElementById('schedulePeriod');
    if (filter.open) filter.close();
    document.getElementById('scheduleFilterLaunch').disabled = true;
    document.getElementById('schedulePeriodStatus').textContent = '';
    selectedUmkdSubject = null;
    lastRenderedScreenKey = '';
    document.getElementById('cityModal').classList.remove('active');
    document.getElementById('accentModal').classList.remove('active');
    closeUmkdFile();
    document.querySelectorAll('.content-hidden').forEach(el => el.classList.remove('content-hidden'));
    document.getElementById('passwordInput').value = '';
    document.getElementById('passwordInput').type = 'password';
    document.getElementById('passwordToggleBtn').classList.remove('visible');
    document.getElementById('passwordToggleBtn').setAttribute('aria-label', 'Показать пароль');
    document.getElementById('passwordEyeIcon').innerHTML = EYE_ICON_OPEN;
    document.getElementById('loginSubmitBtn').disabled = false;
    document.getElementById('loginSubmitBtn').textContent = 'Войти';
    setLoginError(null);
    Object.keys(weekScheduleCache).forEach(k => delete weekScheduleCache[k]);
    switchSection('schedule');
    setLoginRestoreState('');
    showLoginOverlay(true);
    updateWeekStepperUI();
  }

  let reloginInFlight = null;
  let renewalFailure = null;
  let sessionRevision = 0;
  function silentRelogin(refreshUpstream = false) {
    if (reloginInFlight && refreshUpstream && !reloginInFlight.refreshUpstream) {
      return reloginInFlight.then(() => silentRelogin(true));
    }
    if (!reloginInFlight) {
      const generation = authGeneration, revision = sessionRevision;
      if (refreshUpstream && renewalFailure?.generation === generation && renewalFailure.revision === revision
        && Date.now() < renewalFailure.until) return Promise.reject(renewalFailure.error);
      const request = performSilentRelogin(refreshUpstream).catch(error => {
        if (refreshUpstream && generation === authGeneration && revision === sessionRevision) {
          renewalFailure = { generation, revision, error, until: Date.now() + (error.retryAfter || 30) * 1000 };
        }
        throw error;
      }).finally(() => {
        if (reloginInFlight === request) reloginInFlight = null;
      });
      request.refreshUpstream = refreshUpstream;
      reloginInFlight = request;
    }
    return reloginInFlight;
  }
  async function performSilentRelogin(refreshUpstream = false) {
    const generation = authGeneration;
    await authStorageWork;
    if (generation !== authGeneration) return false;
    if (lsSafe(() => localStorage.getItem(localCacheKey('signed_out')), null) === '1') return false;
    try {
      const resp = refreshUpstream ? {status:401} : await fetch(`${API_BASE}/api/session`, {
        headers: { 'X-Session-Probe': '1' },
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000),
      });
      if (generation !== authGeneration) return false;
      if(resp.status===401 || resp.status===204){
        if(!window.unilinkDeviceSession)return false;
        // Track the complete restore, not just its headers: logout waits before
        // deleting any cookie that an in-flight restore might still set.
        const work=window.unilinkDeviceSession.restore(()=>generation===authGeneration,refreshUpstream);
        loginNetworkWork=work.catch(()=>false);
        const restored=await work;
        if(generation!==authGeneration)return false;
        if(restored){platonusSession='cookie';sessionRevision++;}
        return restored;
      }
      if (!resp.ok) throw new Error('session_check_unavailable');
      const data = await resp.json();
      if (generation !== authGeneration) return false;
      if (!data.ok) throw new Error('session_check_unavailable');
      platonusSession = 'cookie';
      return true;
    } catch (error) {
      if (generation !== authGeneration) return false;
      throw error;
    }
  }

  async function platonusFetch(path) {
    if (navigator.onLine === false || offlineStudyMode) throw new Error('offline');
    if (!platonusSession) throw new Error('no_session');
    const generation = authGeneration;
    const requestSession = platonusSession;
    const requestRevision = sessionRevision;
    let resp = await fetch(`${API_BASE}${path}`, {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(35000),
    });

    ensureAuthGeneration(generation);
    if (resp.status === 401) {
      const relogged = platonusSession !== requestSession || sessionRevision !== requestRevision || await silentRelogin(true);
      ensureAuthGeneration(generation);
      if (relogged) {
        resp = await fetch(`${API_BASE}${path}`, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: AbortSignal.timeout(35000),
        });
      } else {
        logout(false);
        throw new Error('session_expired');
      }
    }
    ensureAuthGeneration(generation);
    // A route can reject a newly renewed session transiently or lack access.
    // Do not destroy a confirmed fresh login because one route still fails.
    if (resp.status === 401) throw new Error('request_failed: platonus_auth_unavailable');
    if (!resp.ok) {
      let detail = '';
      try {
        const body = await resp.json();
        detail = [body.error, body.platonusStatus, body.detail].filter(Boolean).join(' | ');
      } catch (e) {
        // тело не JSON или уже прочитано — оставляем detail пустым
      }
      throw new Error(detail ? `request_failed: ${detail}` : 'request_failed');
    }
    const data = await resp.json();
    ensureAuthGeneration(generation);
    return data;
  }

  const PLT_DAY_NAMES = { 1: 'Понедельник', 2: 'Вторник', 3: 'Среда', 4: 'Четверг', 5: 'Пятница', 6: 'Суббота', 7: 'Воскресенье' };
  const PLT_GROUP_TYPE_LABEL = { 'Л': 'Лекция', 'ЛЗ': 'Лаб. работа', 'СПЗ': 'Семинар', 'П': 'Практика' };

  // Раскладка показателей: 3 колонки × 2 строки
  //   Ср.тек.1 | Ср.тек.2 | Рейтинг
  //   РК 1     | РК 2     | Экз.
  function orderGradeMetrics(metrics) {
    const slots = [null, null, null, null, null, null];
    const extras = [];

    const slotFor = (name) => {
      const n = (name || '').toLowerCase().replace(/[\s.]/g, '');
      if (/^срт?е?к?.*1$/.test(n) && n.startsWith('ср')) return 0;
      if (/^срт?е?к?.*2$/.test(n) && n.startsWith('ср')) return 1;
      if (n.includes('рейтинг')) return 2;
      if (n.startsWith('рк') && n.endsWith('1')) return 3;
      if (n.startsWith('рк') && n.endsWith('2')) return 4;
      if (n.startsWith('экз')) return 5;
      if (n.startsWith('курс')) return 5;
      return -1;
    };

    // «Экз.» обрабатываем первым, чтобы он занял место раньше «Курс.р.»
    const sorted = [...metrics].sort((a, b) => {
      const isExam = (m) => (m.name || '').toLowerCase().startsWith('экз') ? 0 : 1;
      return isExam(a) - isExam(b);
    });

    sorted.forEach(m => {
      const idx = slotFor(m.name);
      if (idx !== -1 && slots[idx] === null) slots[idx] = m;
      else extras.push(m);
    });

    return { slots, extras };
  }

  // Строит HTML одной карточки оценки по предмету: кольцо-процент (как на
  // сайте Platonus, тем же цветом что прислал сервер) + сетка показателей
  // (Ср.тек./РК/Рейтинг/Экз. и т.п.) — компактно, без кода группы в
  // названии, чтобы не мешал глазу.
  function buildGradeCardHtml(subj, index) {
    const cleanTitle = String(subj.subjectName || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    const percent = Math.max(0, Math.min(100, parseFloat(subj.centerMark) || 0));
    const ringColor = /^(?:#[a-f\d]{3,8}|[a-z]{1,24}|rgba?\([\d\s.,%]+\))$/i.test(String(subj.color || ''))
      ? escapeHtml(subj.color) : 'var(--accent)';
    const r = 22;
    const circumference = 2 * Math.PI * r;
    const dash = (percent / 100) * circumference;

    const metrics = (Array.isArray(subj.exams) ? subj.exams : []).filter(e => e && typeof e.name === 'string');
    const { slots, extras } = orderGradeMetrics(metrics);

    const metricHtml = (e) => e
      ? `<div class="grade-metric">
           <span class="grade-metric-value">${escapeHtml(e.mark ?? '—')}</span>
           <span class="grade-metric-label">${escapeHtml(e.name)}</span>
         </div>`
      : `<div class="grade-metric"></div>`; // пустая ячейка, чтобы колонки не съезжали

    const metricsHtml = slots.map(metricHtml).join('') + extras.map(metricHtml).join('');

    return `
      <details class="grade-card row-enter" data-grade-index="${index}" style="animation-delay:${Math.min(index, 8) * 0.04}s;">
        <summary class="grade-summary">
        <div class="grade-title" title="${escapeHtml(cleanTitle)}">${escapeHtml(cleanTitle)}</div>
        <div class="grade-tutor">${escapeHtml(subj.tutorList || '')}</div>
        <div class="grade-body">
          <div class="grade-ring-wrap">
            <svg viewBox="0 0 54 54">
              <circle class="grade-ring-bg" cx="27" cy="27" r="${r}"></circle>
              <circle class="grade-ring-fg" cx="27" cy="27" r="${r}" stroke="${ringColor}" stroke-dasharray="${dash} ${circumference}"></circle>
            </svg>
            <div class="grade-ring-value">${percent % 1 === 0 ? percent : percent.toFixed(1)}%</div>
          </div>
          <div class="grade-metrics-grid">${metricsHtml}</div>
        </div>
        <span class="grade-details-link">Контрольные точки <svg aria-hidden="true" class="ui-icon profile-gpa-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg></span>
        </summary>
        <div class="grade-details-body"></div>
      </details>
    `;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
  }
  function loadingHtml(label, compact = false) {
    return window.unilinkLoading.html(label, compact);
  }
  function studentGroup(student) {
    const candidates = [student.studentGroupName, student.groupName, student.academicGroupName,
      student.studyGroupName, student.group, student.studentGroup, student.studyGroup, student.academicGroup,
      student.studentInfo?.groupName, student.student?.groupName];
    for (const candidate of candidates) {
      const name = typeof candidate === 'object' && candidate ? candidate.name || candidate.groupName : candidate;
      if (typeof name === 'string' && name.trim()) return name.trim().slice(0,120);
    }
    return null;
  }
  function studentCourse(student) {
    for (const value of [student.courseNumber, student.course, student.studyCourse, student.yearOfStudy,
      student.studentInfo?.course, student.student?.course]) {
      const course = Number(value);
      if (Number.isInteger(course) && course>=1 && course<=8) return course;
    }
    return null;
  }
  function mergeStudentProfile(student) {
    const previous = platonusStudent;
    if (!previous || Number(previous.studentID) !== Number(student.studentID)) return student;
    const group = studentGroup(student) || studentGroup(previous);
    const course = studentCourse(student) || studentCourse(previous);
    return { ...student, ...(group ? { studentGroupName: group } : {}), ...(course ? { courseNumber: course } : {}) };
  }
  function renderProfile(animate = true) {
    const container = document.getElementById('profileContainer');
    if (!platonusStudent) {
      swapContent(container, `
        <span class="masthead-eyebrow" style="margin-bottom:10px; display:block;">Профиль</span>
        <div class="notice-panel">
          <div class="notice-title">Вы не вошли в аккаунт</div>
          <div class="notice-hint">Войдите с логином и паролем от Platonus, чтобы увидеть профиль.</div>
        </div>
      `, animate);
      return;
    }

    const s = platonusStudent;
    const academicGpa = s.academicGpa == null || String(s.academicGpa).trim() === ''
      ? NaN : Number(String(s.academicGpa).trim().replace(',', '.'));
    const hasAcademicGpa = Number.isFinite(academicGpa) && academicGpa >= 0;
    const gpaText = hasAcademicGpa ? academicGpa.toFixed(2).replace('.', ',') : '—';
    const gpaExpanded = document.getElementById('profileGpaDetails')?.open || false;
    const notificationsExpanded = document.getElementById('profileNotifications')?.open || false;
    const initials = String(s.studentName || '').split(' ').filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();

    const html = `
      <div class="profile-layout">
      <div class="profile-toolbar">
        <span class="profile-brand">uniq<span class="brand-dot">.</span></span>
        <span class="masthead-eyebrow">Профиль</span>
      </div>
      <div class="profile-header profile-hero">
        <div class="profile-avatar">${escapeHtml(initials || '?')}</div>
        <div class="profile-header-info">
          <div class="profile-name">${escapeHtml(s.studentName || 'Студент')}</div>
          <div class="profile-study-info"><span>${escapeHtml(studentGroup(s) || 'Группа не указана')}</span><span>${studentCourse(s) ? `${studentCourse(s)} курс` : 'Курс не указан'}</span></div>
          <div class="profile-id">ID: ${escapeHtml(s.studentID ?? '—')}</div>
        </div>
      </div>

<details class="gpa-card profile-gpa" id="profileGpaDetails" ${gpaExpanded ? 'open' : ''}>
        <summary class="profile-gpa-summary" aria-label="Академический GPA ${gpaText} из 4: раскрыть остальные показатели">
          <span class="profile-gpa-copy"><span class="gpa-label">Средний балл</span><span class="profile-gpa-score">${gpaText}<span>/ 4,00</span></span>${!hasAcademicGpa ? '<span class="profile-gpa-unavailable">Показатель пока недоступен</span>' : ''}</span>
          <span class="profile-gpa-toggle">GPA <svg aria-hidden="true" class="ui-icon profile-chevron profile-gpa-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg></span>
        </summary>
        <div class="profile-gpa-extra">
        <div class="gpa-row"><span class="gpa-label">Научный GPA</span><span class="gpa-value">${escapeHtml(s.scientificGpa ?? '—')}</span></div>
        <div class="gpa-row"><span class="gpa-label">Социальный GPA</span><span class="gpa-value">${escapeHtml(s.socialGpa ?? '—')}</span></div>
        <div class="gpa-row"><span class="gpa-label">Интегральный GPA</span><span class="gpa-value">${escapeHtml(s.integralGpa ?? '—')}</span></div>
        </div>
      </details>

      <section class="profile-block" aria-labelledby="profileStudyHeading">
      <h2 id="profileStudyHeading">Учёба</h2>
      <nav class="profile-study-tiles" aria-label="Учебные разделы">
        <button type="button" class="profile-study-tile" data-action="switchSection('umkd')">
          <span class="profile-tile-icon"><svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M12 6v15M12 6C9 4 6 3 3 4v15c3-1 6 0 9 2 3-2 6-3 9-2V4c-3-1-6 0-9 2Z"/></svg></span>
          <span class="profile-tile-title">УМКД</span><span class="profile-tile-caption">Учебные материалы</span>
          <svg aria-hidden="true" class="ui-icon profile-tile-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg>
        </button>
        <button type="button" class="profile-study-tile" data-action="switchSection('exams')">
          <span class="profile-tile-icon"><svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><rect x="4" y="5" width="16" height="16" rx="3"/><path d="M8 3v4m8-4v4M4 11h16m-12 5 2 2 5-5"/></svg></span>
          <span class="profile-tile-title">Экзамены</span><span class="profile-tile-caption">Расписание сессии</span>
          <svg aria-hidden="true" class="ui-icon profile-tile-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg>
        </button>
        <button type="button" class="profile-study-tile" data-action="switchSection('calendar')" aria-label="Академический календарь">
          <span class="profile-tile-icon"><svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><rect x="4" y="5" width="16" height="16" rx="3"/><path d="M8 3v4m8-4v4M4 11h16m-11 4h2m3 0h2m-7 3h2"/></svg></span>
          <span class="profile-tile-title">Академкалендарь</span><span class="profile-tile-caption">Семестр, РК и сессия</span>
          <svg aria-hidden="true" class="ui-icon profile-tile-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg>
        </button>
        <button type="button" class="profile-study-tile" data-action="switchSection('transcript')">
          <span class="profile-tile-icon"><svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6M8 13h8m-8 4h5"/></svg></span>
          <span class="profile-tile-title">Транскрипт</span><span class="profile-tile-caption">Оценки за всё обучение</span>
          <svg aria-hidden="true" class="ui-icon profile-tile-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg>
        </button>
      </nav>
      </section>
      <section class="profile-block" aria-labelledby="profileSemesterHeading">
        <h2 id="profileSemesterHeading">Мой семестр</h2>
        <button type="button" class="profile-recap" data-action="openSemesterWrapped()"><svg aria-hidden="true" class="ui-icon profile-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" width="20" height="20"><path d="m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3Z"/><path d="m20 2 .5 1.5L22 4l-1.5.5L20 6l-.5-1.5L18 4l1.5-.5Z"/></svg><span class="profile-row-copy"><strong>Итоги семестра</strong><small>Твой семестр в цифрах</small></span><svg aria-hidden="true" class="ui-icon profile-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg></button>
        <button type="button" class="profile-history" data-study-history><svg aria-hidden="true" class="ui-icon profile-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M3 11a9 9 0 1 1 2 7M3 4v7h7m2-4v5l3 2"/></svg><span class="profile-row-copy"><span>История обучения</span><small data-study-history-count>Оценки и расписание</small></span><svg aria-hidden="true" class="ui-icon profile-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg></button>
      </section>
      <section class="profile-block" aria-labelledby="profileSettingsHeading">
      <h2 id="profileSettingsHeading">Настройки</h2>
      <div class="profile-settings">
      <div id="appUpdateAvailable" class="profile-update-available" role="status" hidden><span class="profile-update-dot" aria-hidden="true"></span>Доступна новая версия</div>
      <button type="button" id="appUpdateButton" class="profile-settings-update" data-action="updateApplication(this)"><span aria-hidden="true" class="profile-row-icon profile-update-icon"><svg class="ui-icon profile-update-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M12 20V4m-6 6 6-6 6 6"/></svg>${window.unilinkLoading.icon()}</span><span id="appUpdateLabel">Обновление приложения</span><span id="appUpdateHint">Проверить</span></button>
      <p id="appUpdateStatus" class="profile-update-status" role="status"></p>
      <details class="profile-notifications" id="profileNotifications" ${notificationsExpanded ? 'open' : ''}>
        <summary><svg aria-hidden="true" class="ui-icon profile-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg><span>Уведомления</span><svg aria-hidden="true" class="ui-icon profile-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m6 9 6 6 6-6"/></svg></summary>
        <div class="profile-notifications-body">
        <label class="push-setting"><span>Push на этом устройстве<small>Сообщения на экране телефона, даже когда uniq. закрыт</small></span><input id="pushEnabled" type="checkbox" role="switch" disabled></label>
        <label class="push-setting"><span><span id="pushTelegramTitle">Сообщения в Telegram</span><small>Для подключённого бота. Новости версий не затрагивает</small></span><input id="pushTelegram" type="checkbox" role="switch" disabled></label>
        <p id="pushStatus" class="push-status" role="status">Подключаем настройки уведомлений…</p>
        <button type="button" id="pushRetry" class="push-retry" hidden>Повторить</button>
        <button type="button" id="pushTest" class="push-retry" hidden>Отправить тестовое уведомление</button>
        </div>
      </details>
      </div>
      </section>
      <button type="button" class="profile-logout-btn" data-action="confirmLogout()"><svg aria-hidden="true" class="ui-icon profile-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4m7 14 5-5-5-5m5 5H9"/></svg>Выйти из аккаунта</button>
      </div>
    `;

    swapContent(container, html, animate, () => { window.unilinkUpdates?.render(); window.unilinkStudy?.render(); window.unilinkPush?.render(); });
  }

  function renderGrades(animate = true) {
    const container = document.getElementById('gradesContainer');
    if (!platonusStudent) {
      swapContent(container, `
        <span class="masthead-eyebrow" style="margin-bottom:10px; display:block;">Оценки</span>
        <div class="notice-panel">
          <div class="notice-title">Вы не вошли в аккаунт</div>
          <div class="notice-hint">Войдите с логином и паролем от Platonus, чтобы увидеть оценки.</div>
        </div>
      `, animate);
      return;
    }

    let html = `<header class="screen-brand grades-toolbar"><span>uniq<span class="brand-dot">.</span></span><div class="grades-heading"><p>Твои результаты</p><h1>Оценки</h1></div></header>`;

    const subjects = Array.isArray(liveJournalData) ? liveJournalData.filter(subj => subj && typeof subj === 'object') : null;
    const displayed = journalSnapshot?.key?.startsWith(`${authGeneration}-${platonusStudent.studentID}-`)
      ? journalSnapshot.key.split('-').slice(-2).map(Number) : null;
    if (subjects?.length) {
      if (gradesLoadFailed || journalSnapshot?.restored) {
        const at = journalSnapshot?.dataAt ?? journalSnapshot?.at;
        const periodLabel = displayed ? ` за ${displayed[1]}-й семестр ${displayed[0]}–${displayed[0]+1}` : '';
        html += `<div class="notice-panel"><div class="notice-hint">Показаны сохранённые оценки${periodLabel}.${at ? ` Последняя загрузка: ${escapeHtml(new Date(at).toLocaleString('ru-RU'))}.` : ''} ${gradesErrorHint()}</div></div>`;
      }
      html += subjects.map((subj, index) => buildGradeCardHtml(subj, index)).join('');
    } else if (gradesLoadFailed) {
      html += `<div class="notice-panel"><div class="notice-title">Не удалось загрузить оценки</div><div class="notice-hint">${gradesErrorHint()} <button type="button" class="back-link" id="retryGradesBtn">Повторить</button></div></div>`;
    } else if (journalSnapshot?.empty) {
      html += '<div class="notice-panel">Platonus пока не вернул оценки за этот семестр.</div>';
    } else {
      html += loadingHtml('Оценки загружаются');
    }
    if (gradesLoadFailed || manualJournalPeriod) {
      const now = new Date();
      const spring = now.getMonth() < 8;
      const year = displayed?.[0] ?? now.getFullYear() - Number(spring);
      const term = manualJournalPeriod?.term ?? displayed?.[1] ?? (spring ? 2 : 1);
      html += `<form class="notice-panel journal-period-form" id="journalPeriodForm"><label>Год начала учебного года <input name="year" type="number" min="1900" max="2200" required value="${manualJournalPeriod?.year ?? year}"></label> <label>Семестр <select name="term"><option value="1">Осенний</option><option value="2" ${term === 2 ? 'selected' : ''}>Весенний</option></select></label> <button class="back-link" type="submit">Загрузить оценки</button></form>`;
    }

    swapContent(container, html, animate, () => {
      container.querySelector?.('#retryGradesBtn')?.addEventListener('click', () => refreshGrades(true));
      container.querySelector?.('#journalPeriodForm')?.addEventListener('submit', event => {
        event.preventDefault();
        const form = event.currentTarget;
        const year = Number(form.elements.year.value), term = Number(form.elements.term.value);
        if (!Number.isInteger(year) || year < 1900 || year > 2200 || ![1, 2].includes(term)) return;
        manualJournalPeriod = {year, term, generation: authGeneration};
        refreshGrades(true);
      });
      const current = trueCurrentWeekInfo || liveScheduleWeekInfo;
      window.unilinkGradeDetails?.attach(container, {
        subjects: subjects || [], studentID: platonusStudent?.studentID, generation: authGeneration,
        year: displayed?.[0] ?? current?.studyYear ?? current?.selectedStudyYear,
        term: displayed?.[1] ?? current?.term ?? current?.selectedTerm, fetch: platonusFetch,
        calendar: force => window.univerAcademic.loadCalendar({ student: platonusStudent, fetch: platonusFetch }, force),
      });
    });
  }

  function openSemesterWrapped() {
    const period = trueCurrentWeekInfo || liveScheduleWeekInfo;
    if (!platonusStudent || !window.UniverWrapped) return;
    if (!period) {
      const caption = document.querySelector('.profile-recap small, .wrapped-launch-caption');
      if (caption) caption.textContent = 'Расписание ещё загружается. Попробуй открыть итоги чуть позже.';
      return;
    }
    Object.values(weekScheduleCache).forEach(entry => {
      if (Number(entry.weekInfo?.studyYear) === Number(period.studyYear) && Number(entry.weekInfo?.term) === Number(period.term)) {
        window.UniverWrapped.capture({ student: platonusStudent, period, entry });
      }
    });
    window.UniverWrapped.open({ student: platonusStudent, period });
  }

  function renderCurrentSection() {
    if (currentSection === 'profile') renderProfile(false);
    else if (currentSection === 'grades') renderGrades(false);
    else if (currentSection === 'schedule') renderSchedule(false);
    else if (currentSection === 'umkd' && selectedUmkdSubject === null) renderUmkdSubjects(false);
    else if (['calendar', 'transcript'].includes(currentSection)) openAcademicSection(currentSection);
  }

  function openAcademicSection(section) {
    const term = trueCurrentWeekInfo?.term || liveScheduleWeekInfo?.selectedTerm || (new Date().getMonth() >= 8 ? 1 : 2);
    window.univerAcademic?.open(section, { student: platonusStudent, fetch: platonusFetch,
      currentPeriod: { course: platonusStudent ? studentCourse(platonusStudent) : null, term } });
  }

  function retryLiveLoad() {
    haptic('light');
    scheduleLoadFailed = false;
    scheduleLoadError = null;
    renderSchedule(false);
    updateStatusBarAndLive();
    loadLiveStudentData();
  }

  // Оценки и УМКД не зависят друг от друга — грузим одновременно.
  // Если запрос не удался, возвращаем null, и старые (кэшированные) данные остаются.
  let journalRequest = null;
  let journalSnapshot = null, umkdRequest = null, umkdSnapshot = null;
  let desiredJournalKey = null, desiredUmkdKey = null;
  let manualJournalPeriod = null, journalPeriodRequest = null, journalLoadError = null;
  function gradesErrorHint() {
    const code = journalLoadError?.code;
    if (code === 'login_rate_limit') return 'Достигнут лимит восстановления входа. Повтори через несколько минут.';
    if (code === 'platonus_unreachable') return 'Platonus не отвечает на запрос восстановления входа.';
    if (code === 'journal_period_unavailable') return 'Не удалось определить семестр. Выбери его ниже.';
    if (journalLoadError?.message === 'session_check_unavailable') return 'Не удалось восстановить вход в Platonus.';
    return gradesLoadFailed ? 'Не удалось получить данные из Platonus.' : '';
  }
  function fetchJournal(year, term, force = false) {
    if (navigator.onLine === false || offlineStudyMode) return Promise.resolve(liveJournalData);
    const studentID = platonusStudent && platonusStudent.studentID;
    const generation = authGeneration;
    if (manualJournalPeriod?.generation === generation
      && (manualJournalPeriod.year !== Number(year) || manualJournalPeriod.term !== Number(term))) return Promise.resolve(null);
    const key = `${generation}-${studentID}-${year}-${term}`;
    desiredJournalKey = key;
    if (journalRequest?.key === key) return journalRequest.work;
    if (!force && journalSnapshot?.key === key && Date.now() - journalSnapshot.at < (journalSnapshot.empty ? 5000 : 30000)) return Promise.resolve(liveJournalData);
    const journalWork = studentID ? platonusFetch(`/api/grades?studentID=${studentID}&year=${year}&term=${term}`)
      .then(journal => {
        if (generation !== authGeneration || journalRequest !== pending || desiredJournalKey !== key) return null;
        if (!Array.isArray(journal)) throw new Error('invalid_journal');
        if (generation === authGeneration) {
          if (!journal.length) {
            // Platonus can temporarily return []: retry on the next visible refresh,
            // without erasing the same semester's cards or persisting an empty journal.
            if (journalSnapshot && journalSnapshot.key !== key) liveJournalData = null;
            const dataAt = liveJournalData?.length ? journalSnapshot?.dataAt ?? journalSnapshot?.at ?? 0 : 0;
            journalSnapshot = { key, at: Date.now(), dataAt, empty: true, restored: !!liveJournalData?.length };
            gradesLoadFailed = false;
            journalLoadError = null;
            if (currentSection === 'grades') renderGrades(false);
            return null;
          }
          liveJournalData = journal;
          window.unilinkStudy?.bind(platonusStudent, localCacheKey('academic'));
          window.unilinkStudy?.grades(`${year}/${term}`, journal);
          journalSnapshot = { key, at: Date.now() };
          window.UniverWrapped?.capture({ student: platonusStudent, period: { studyYear: year, term }, journal });
          gradesLoadFailed = false;
          journalLoadError = null;
          if (currentSection === 'grades') renderGrades(false);
          saveCachedStudentData();
        }
        return journal;
      }).catch(error => {
        if (generation === authGeneration && journalRequest === pending && desiredJournalKey === key) {
          gradesLoadFailed = true;
          journalLoadError = error;
          if (currentSection === 'grades') renderGrades(false);
        }
        return null;
      }) : Promise.resolve(null);
    const pending = { key, work: journalWork };
    journalRequest = pending;
    journalWork.finally(() => { if (journalRequest === pending) journalRequest = null; });
    return journalWork;
  }
  function fetchUmkd(year, term, force = false) {
    const generation = authGeneration;
    const key = `${generation}-${year}-${term}`;
    desiredUmkdKey = key;
    if (umkdRequest?.key === key) return umkdRequest.work;
    if (!force && umkdSnapshot?.key === key && Date.now() - umkdSnapshot.at < 300000) return Promise.resolve(liveUmkdData);
    const work = platonusFetch(`/api/umkd?year=${year}&term=${term}`).then(umkd => {
      if (generation !== authGeneration || umkdRequest !== pending || desiredUmkdKey !== key) return null;
      if (!umkd || !Array.isArray(umkd.records)) throw new Error('invalid_umkd');
      if (generation === authGeneration) {
        liveUmkdData = umkd;
        umkdLoadFailed = false;
        umkdSnapshot = { key, at: Date.now() };
        if (currentSection === 'umkd' && selectedUmkdSubject === null) renderUmkdSubjects(false);
        saveCachedStudentData();
      }
      return umkd;
    }).catch(() => {
      if (generation === authGeneration && umkdRequest === pending && desiredUmkdKey === key) {
        umkdLoadFailed = true;
        if (currentSection === 'umkd' && selectedUmkdSubject === null) renderUmkdSubjects(false);
      }
      return null;
    });
    const pending = { key, work };
    umkdRequest = pending;
    work.finally(() => { if (umkdRequest === pending) umkdRequest = null; });
    return work;
  }
  function fetchGradesAndUmkd(year, term) {
    return Promise.all([
      fetchJournal(year, term),
      fetchUmkd(year, term),
    ]).then(([journal, umkd]) => ({ journal, umkd }));
  }
  function refreshGrades(force = false) {
    if (!platonusStudent?.studentID || !platonusSession || offlineStudyMode || navigator.onLine === false) return;
    const generation = authGeneration, student = platonusStudent;
    if (manualJournalPeriod?.generation === generation) return fetchJournal(manualJournalPeriod.year, manualJournalPeriod.term, force);
    const saved = journalSnapshot?.key.startsWith(`${generation}-${student.studentID}-`)
      ? journalSnapshot.key.split('-').slice(-2).map(Number) : null;
    const [year, term] = trueCurrentWeekInfo ? [trueCurrentWeekInfo.studyYear, trueCurrentWeekInfo.term]
      : liveScheduleWeekInfo?.selectedStudyYear && liveScheduleWeekInfo.selectedTerm
        ? [liveScheduleWeekInfo.selectedStudyYear, liveScheduleWeekInfo.selectedTerm] : saved || [];
    if (year && term) return fetchJournal(year, term, force);
    if (journalPeriodRequest?.generation === generation) return journalPeriodRequest.work;
    const current = () => generation === authGeneration && student.studentID === platonusStudent?.studentID;
    const work = (async () => {
      try {
        const data = await window.univerAcademic.loadCalendar({student, fetch:platonusFetch}, force);
        if (!current() || manualJournalPeriod?.generation === generation) return;
        if (liveScheduleWeekInfo?.selectedStudyYear && liveScheduleWeekInfo.selectedTerm) {
          return fetchJournal(liveScheduleWeekInfo.selectedStudyYear, liveScheduleWeekInfo.selectedTerm, force);
        }
        const today = new Date().toLocaleDateString('sv-SE', {timeZone:'Asia/Almaty'});
        const matches = Number(data?.studentID) === Number(student.studentID) && Array.isArray(data.gradingPeriods)
          ? data.gradingPeriods.filter(item => item.periods?.some(period => today >= period.start && today <= period.end)) : [];
        if (matches.length !== 1 || !Number.isInteger(matches[0].studyYear) || ![1,2].includes(matches[0].term)) {
          throw Object.assign(new Error('journal_period_unavailable'), {code:'journal_period_unavailable'});
        }
        return fetchJournal(matches[0].studyYear, matches[0].term, force);
      } catch (error) {
        if (current() && !liveScheduleWeekInfo && manualJournalPeriod?.generation !== generation) {
          journalLoadError = error;
          gradesLoadFailed = true;
          if (currentSection === 'grades') renderGrades(false);
        }
      }
    })().finally(() => { if (journalPeriodRequest?.work === work) journalPeriodRequest = null; });
    journalPeriodRequest = {generation, work};
    return work;
  }

  function schedulePhase(info = trueCurrentWeekInfo || browsedWeekInfo) {
    const entry = info && weekScheduleCache[weekCacheKey(info.studyYear, info.term, info.week)];
    return window.unilinkScheduleDates?.phase(entry);
  }

  async function currentTimetable(initial, profile, generation) {
    const loadCalendar = () => window.univerAcademic.loadCalendar({student:platonusStudent,fetch:platonusFetch}).catch(() => null);
    const cachedId = platonusStudent?.studentID;
    const earlyCalendar = cachedId ? loadCalendar() : null;
    let data, failure;
    try { data = await initial; } catch (err) { failure = err; }
    ensureAuthGeneration(generation);
    const id = platonusStudent?.studentID || data?.studentID || (await profile).studentID;
    ensureAuthGeneration(generation);
    if (!platonusStudent?.studentID) platonusStudent = {...platonusStudent, studentID:id};
    const calendar = await (cachedId === id && earlyCalendar ? earlyCalendar : loadCalendar());
    ensureAuthGeneration(generation);
    if (calendar) window.unilinkScheduleDates.setTerms(calendar.gradingPeriods);
    window.unilinkScheduleDates.setPeriods?.(data);
    const phase = data?.startSemesterPeriod && data?.finishSemesterPeriod
      ? window.unilinkScheduleDates.phase({weekInfo:{studyYear:Number(data.selectedStudyYear),term:Number(data.selectedTerm)},
          semesterStart:data.startSemesterPeriod,semesterEnd:data.finishSemesterPeriod})
      : schedulePhase();
    if (phase?.kind === 'lessons') {
      const matches = Number(data?.selectedWeek) === phase.week && Number(data?.selectedTerm) === phase.term
        && Number(data?.selectedStudyYear) === phase.studyYear;
      const schedule = matches ? data : await platonusFetch(`/api/schedule?studentID=${id}&year=${phase.studyYear}&term=${phase.term}&week=${phase.week}`);
      ensureAuthGeneration(generation);
      if (!data?.studyYearTermMap && schedule.studyYearTermMap) window.unilinkScheduleDates.setPeriods?.(schedule);
      return {...schedule, selectedWeek:phase.week, defaultSelectedWeek:phase.week, selectedTerm:phase.term,
        defaultSelectedTerm:phase.term, selectedStudyYear:phase.studyYear, defaultSelectedStudyYear:phase.studyYear};
    }
    if (!data) throw failure;
    return data;
  }

  async function loadLiveStudentData() {
    if (navigator.onLine === false || offlineStudyMode) return;
    if (liveLoadInFlight) return;
    const generation = authGeneration;
    liveLoadInFlight = true;
    scheduleLoadFailed = false;

    try {
      // Если с прошлого раза известны студент и семестр, всё стартует сразу
      // и параллельно, а не по цепочке «профиль → расписание → оценки → УМКД».
      const cachedID = platonusStudent && platonusStudent.studentID;
      const ci = liveScheduleWeekInfo;
      const cachedKey = (ci && ci.selectedStudyYear && ci.selectedTerm)
        ? `${ci.selectedStudyYear}-${ci.selectedTerm}` : null;
      const earlyExtras = (cachedID && cachedKey)
        ? fetchGradesAndUmkd(ci.selectedStudyYear, ci.selectedTerm) : null;
      let scheduleExtras = null, scheduleExtrasKey = null;
      // Cached semester data can refresh grades/UMKD before a slow schedule returns.
      if (earlyExtras) earlyExtras.then(extras => {
        if (generation !== authGeneration) return;
        const info = liveScheduleWeekInfo;
        if (!info || `${info.selectedStudyYear}-${info.selectedTerm}` !== cachedKey) return;
        if (extras.umkd) liveUmkdData = extras.umkd;
        if (currentSection === 'grades' || currentSection === 'umkd') renderCurrentSection();
        saveCachedStudentData();
      }).catch(() => {});

      const gpaPromise = platonusFetch(cachedID ? '/api/gpa' : '/api/gpa?summary=1').then(gpa => {
        ensureAuthGeneration(generation);
        platonusStudent = mergeStudentProfile(gpa);
        window.UniverWrapped?.capture({ student: platonusStudent, period: trueCurrentWeekInfo || liveScheduleWeekInfo });
        csSet('platonus_student', JSON.stringify(platonusStudent));
        if (currentSection === 'profile') renderProfile(false);
        if (currentSection === 'grades' && !liveScheduleWeekInfo) refreshGrades();
        if (!cachedID) refreshStudyProfile();
        return gpa;
      });
      const schedPromise = platonusFetch(cachedID ? `/api/schedule?studentID=${cachedID}` : '/api/schedule');

      // A slow profile refresh must not delay the schedule when studentID is cached.
      gpaPromise.catch(err => {
        if (generation === authGeneration && err.message !== 'session_expired') console.error('Failed to load GPA/profile', err);
      });

      // 2) Расписание — показываем сразу, не дожидаясь оценок и УМКД
      try {
        const schedule = await (window.unilinkScheduleDates?.phase
          ? currentTimetable(schedPromise, gpaPromise, generation) : schedPromise);
        if (generation !== authGeneration) return;
        if (!platonusStudent?.studentID) {
          const id = Number(schedule.studentID);
          if (Number.isSafeInteger(id) && id > 0) platonusStudent = { ...platonusStudent, studentID: id };
          else await gpaPromise;
          ensureAuthGeneration(generation);
        }
        let entry = buildScheduleEntryFromPlatonus(schedule, false);

        // Без явной недели Platonus может вернуть расписание другой недели
        // (в selectedWeek бывает заглушка), хотя «текущей» назвал шестую.
        // Если данные не подтверждают друг друга, перезапрашиваем явно.
        const w = normWeekInfo(entry.weekInfo);
        if (!earlyExtras && w.studyYear && w.term) {
          scheduleExtrasKey = `${w.studyYear}-${w.term}`;
          scheduleExtras = fetchGradesAndUmkd(w.studyYear, w.term);
        }
        const trusted = Number(schedule.selectedWeek) === w.week
          && Number(schedule.selectedTerm) === w.term
          && Number(schedule.selectedStudyYear) === w.studyYear;
        if (!trusted) {
          const explicit = await platonusFetch(
            `/api/schedule?studentID=${cachedID || platonusStudent.studentID}&year=${w.studyYear}&term=${w.term}&week=${w.week}`
          );
          if (generation !== authGeneration) return;
          entry = buildScheduleEntryFromPlatonus(explicit, true, w);
        }

        if (trueCurrentWeekInfo && (trueCurrentWeekInfo.term !== entry.weekInfo.term
          || trueCurrentWeekInfo.studyYear !== entry.weekInfo.studyYear)) userNavigatedWeek = false;
        trueCurrentWeekInfo = { ...normWeekInfo(entry.weekInfo) };
        cacheWeekEntry(entry);

        // Это и есть «настоящая текущая» неделя (Platonus сам её выбрал).
        // Запоминаем отдельным снимком, он не затрётся при листании стрелками.
        trueCurrentSchedule = entry.schedule;
        trueCurrentLessonTimes = entry.lessonTimes;

        if (!userNavigatedWeek) {
          applyWeekCacheEntry(entry);
        } else {
          // Пользователь уже ушёл на другую неделю — экран не трогаем.
          liveScheduleWeekInfo = {
            selectedTerm: entry.weekInfo.term,
            selectedStudyYear: entry.weekInfo.studyYear,
            selectedWeek: entry.weekInfo.week,
          };
        }
      } catch (err) {
        if (generation !== authGeneration) return;
        console.error('Failed to load/parse schedule', err);
        scheduleLoadFailed = true;
        scheduleLoadError = err;
      }

      detectToday();
      updateStatusBarAndLive();
      updateWeekStepperUI();
      renderCurrentSection();
      saveCachedStudentData();

      startPastWeekPrefetch();

      // 3) Оценки и УМКД
      const info = liveScheduleWeekInfo;
      if (info && info.selectedStudyYear && info.selectedTerm) {
        const key = `${info.selectedStudyYear}-${info.selectedTerm}`;
        const extras = (earlyExtras && cachedKey === key)
          ? await earlyExtras
          : (scheduleExtras && scheduleExtrasKey === key)
            ? await scheduleExtras
            : await fetchGradesAndUmkd(info.selectedStudyYear, info.selectedTerm);
        if (generation !== authGeneration) return;
        if (extras.umkd) liveUmkdData = extras.umkd;
      } else {
        // Год/семестр не определились — пробуем УМКД с текущим годом как запасной вариант.
        if (currentSection === 'grades') refreshGrades();
        const u = await platonusFetch(`/api/umkd?year=${new Date().getFullYear()}&term=1`).catch(() => null);
        if (generation !== authGeneration) return;
        if (u) liveUmkdData = u;
      }

      renderCurrentSection();
      saveCachedStudentData();
    } finally {
      if (generation === authGeneration) {
        liveLoadInFlight = false;
        if (platonusStudent) window.univerAcademic?.prefetch?.({student:platonusStudent,fetch:platonusFetch});
        if (platonusStudent && platonusSession) fetchExams();
      }
    }
  }

  let studyProfileRequest = null;
  function refreshStudyProfile() {
    const generation = authGeneration;
    if (studyProfileRequest?.generation === generation) return studyProfileRequest.work;
    const work = platonusFetch('/api/gpa').then(student => {
      if (generation !== authGeneration) return;
      platonusStudent = mergeStudentProfile(student);
      window.UniverWrapped?.capture({ student: platonusStudent, period: trueCurrentWeekInfo || liveScheduleWeekInfo });
      csSet('platonus_student', JSON.stringify(platonusStudent));
      if (currentSection === 'profile') renderProfile(false);
      saveCachedStudentData();
    }).catch(() => {});
    const pending = { generation, work };
    studyProfileRequest = pending;
    work.finally(() => { if (studyProfileRequest === pending) studyProfileRequest = null; });
    return work;
  }
  function refreshVisibleAcademicData() {
    if (document.hidden || !platonusSession) return;
    if (currentSection === 'exams') fetchExams();
    if (currentSection === 'grades') { refreshGrades(); return; }
    const info = liveScheduleWeekInfo;
    if (currentSection === 'profile' && platonusStudent && !studentGroup(platonusStudent)) refreshStudyProfile();
    if (info?.selectedStudyYear && info?.selectedTerm) {
      if (currentSection === 'umkd') fetchUmkd(info.selectedStudyYear, info.selectedTerm);
    } else if (currentSection === 'umkd' && !liveLoadInFlight) loadLiveStudentData();
  }

  const CITY_COORDS = {
    'Актау':            { lat: 43.6481, lon: 51.1801 },
    'Актобе':           { lat: 50.2839, lon: 57.2094 },
    'Алматы':           { lat: 43.2220, lon: 76.8512 },
    'Астана':           { lat: 51.1605, lon: 71.4704 },
    'Атырау':           { lat: 47.1164, lon: 51.8792 },
    'Жезказган':        { lat: 47.7838, lon: 67.7128 },
    'Караганда':        { lat: 49.8047, lon: 73.1094 },
    'Кокшетау':         { lat: 53.2833, lon: 69.4167 },
    'Костанай':         { lat: 53.2144, lon: 63.6246 },
    'Конаев':           { lat: 43.8567, lon: 77.0667 },
    'Кызылорда':        { lat: 44.8479, lon: 65.4999 },
    'Павлодар':         { lat: 52.2873, lon: 76.9674 },
    'Петропавловск':    { lat: 54.8667, lon: 69.1500 },
    'Семей':            { lat: 50.4111, lon: 80.2275 },
    'Талдыкорган':      { lat: 45.0167, lon: 78.3667 },
    'Тараз':            { lat: 42.9000, lon: 71.3667 },
    'Туркестан':        { lat: 43.3000, lon: 68.2667 },
    'Уральск':          { lat: 51.2333, lon: 51.3667 },
    'Усть-Каменогорск': { lat: 49.9483, lon: 82.6275 },
    'Шымкент':          { lat: 42.3000, lon: 69.6000 },
    'Ұлытау':           { lat: 48.5667, lon: 67.0333 }
  };

  function weatherDescription(code) {
    const map = {
      0: 'Ясно', 1: 'Малооблачно', 2: 'Облачно с прояснениями', 3: 'Пасмурно',
      45: 'Туман', 48: 'Изморозь',
      51: 'Морось', 53: 'Морось', 55: 'Морось',
      61: 'Дождь', 63: 'Дождь', 65: 'Сильный дождь',
      71: 'Снег', 73: 'Снег', 75: 'Сильный снегопад',
      80: 'Ливень', 81: 'Ливень', 82: 'Сильный ливень',
      95: 'Гроза'
    };
    return map[code] || 'Погода';
  }

  async function fetchDayWeatherDetails(location, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${location.lat}&longitude=${location.lon}&current=temperature_2m,weather_code,cloud_cover,is_day&daily=sunrise,sunset&forecast_days=1&timezone=auto&timeformat=unixtime`;
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error('bad status ' + response.status);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  let dayOffWeatherCache = { city: null, data: null, timestamp: 0 };
  // The header and day-off card often mount together. Share the forecast
  // without making the header wait for the air quality service.
  const weatherRequests = new Map();
  function cityWeather(city, load) {
    const last = weatherRequests.get(load);
    if (last?.city === city && Date.now() < last.expires) return last.promise;
    const entry = {city, expires: Date.now() + 300000};
    entry.promise = load(CITY_COORDS[city]).catch(error => {
      if (weatherRequests.get(load) === entry) weatherRequests.delete(load);
      throw error;
    });
    weatherRequests.set(load, entry);
    return entry.promise;
  }

  function renderDayOffWeatherHtml(data) {
    const target = document.getElementById('dayOffWeatherDetail');
    if (!target) return;
    let city = lsSafe(() => localStorage.getItem('user_city'), null);
    if (!city || !CITY_COORDS[city]) city = 'Караганда';
    target.innerHTML = smartWeatherHtml(city, data);
    window.unilinkMotion?.cascade?.(target);
  }

  let dayWeatherRequest = 0;
  async function fillDayOffWeather() {
    const request = ++dayWeatherRequest;
    const el = document.getElementById('dayOffWeatherDetail');
    if (!el) return;
    let savedCity = lsSafe(() => localStorage.getItem('user_city'), null);
    if (!savedCity || !CITY_COORDS[savedCity]) savedCity = 'Караганда';

    const cacheFresh = dayOffWeatherCache.city === savedCity
      && (Date.now() - dayOffWeatherCache.timestamp) < 5 * 60 * 1000;
    if (cacheFresh) {
      renderDayOffWeatherHtml(dayOffWeatherCache.data);
      return;
    }

    el.innerHTML = weatherSkeletonHtml();
    try {
      const [weather, air] = await Promise.allSettled([
        cityWeather(savedCity, fetchDayWeatherDetails), cityWeather(savedCity, fetchAirQuality)
      ]);
      if (weather.status !== 'fulfilled') throw weather.reason;
      const data = { ...weather.value, airQuality: air.status === 'fulfilled' ? air.value.current?.us_aqi : null };
      if (request !== dayWeatherRequest || document.getElementById('dayOffWeatherDetail') !== el || (lsSafe(() => localStorage.getItem('user_city'), null) || 'Караганда') !== savedCity) return;
      dayOffWeatherCache = { city: savedCity, data, timestamp: Date.now() };
      renderDayOffWeatherHtml(data);
    } catch (e) {
      const stillThere = document.getElementById('dayOffWeatherDetail');
      if (request === dayWeatherRequest && stillThere === el) stillThere.innerHTML = 'не удалось загрузить погоду';
    }
  }

  let weatherRequest = 0;
  async function fetchAirQuality(location) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${location.lat}&longitude=${location.lon}&current=us_aqi`, { signal: controller.signal });
      if (!response.ok) throw new Error('Air quality unavailable');
      return await response.json();
    } finally { clearTimeout(timer); }
  }
  function smartWeatherHtml(city, data) {
    const cur = data.current || {};
    const night = cur.is_day === 0;
    const rise = data.daily?.sunrise?.[0], set = data.daily?.sunset?.[0];
    const now = cur.time;
    const validArc = Number.isFinite(rise) && Number.isFinite(set) && set > rise && Number.isFinite(now);
    const progress = validArc ? Math.max(0, Math.min(1, (now - rise) / (set - rise))) : 0;
    const arcPath = Array.from({ length: 201 }, (_, i) => `${i ? 'L' : 'M'}${(72 + 228 * i / 200).toFixed(2)} ${(148 - 120 * Math.pow(Math.sin(Math.PI * i / 200), 2.3)).toFixed(2)}`).join(' ');
    const x = 72 + 228 * progress;
    const y = 148 - 120 * Math.pow(Math.sin(Math.PI * progress), 2.3);
    const clock = value => Number.isFinite(value) ? new Date((value + (data.utc_offset_seconds || 0)) * 1000).toISOString().slice(11,16) : '—';
    const metric = value => Number.isFinite(value) ? Math.round(value) : '—';
    const aqi = data.airQuality;
    const hasAqi = Number.isFinite(aqi);
    const quality = !hasAqi ? 'Нет данных' : aqi <= 50 ? 'Хороший' : aqi <= 100 ? 'Умеренный' : aqi <= 150 ? 'Для чувствительных групп' : aqi <= 200 ? 'Нездоровый' : aqi <= 300 ? 'Очень плохой' : 'Опасный';
    return `<section class="smart-weather ${night ? 'weather-night' : 'weather-day'}" aria-label="Погода в городе ${escapeHtml(city)}">
      <div class="weather-sky-symbol ${night ? 'weather-moon' : 'weather-sun'}" aria-hidden="true"></div>
      <div class="weather-card-avatar" aria-hidden="true">${escapeHtml((platonusStudent?.studentName || '').split(' ').filter(Boolean).slice(0, 2).map(name => name[0]).join('') || 'U')}</div>
      <div class="weather-location"><svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M20 10c0 6-8 11-8 11S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></svg><span>${escapeHtml(city)}</span></div>
      <div class="weather-scene">
        <div class="weather-solar-track" aria-hidden="true">
        <svg class="weather-solar-path" viewBox="0 0 320 165" preserveAspectRatio="none" aria-hidden="true"><path d="${arcPath}" vector-effect="non-scaling-stroke"/></svg>
        ${validArc && !night ? `<svg class="ui-icon weather-solar-sun" style="left:${(x / 320 * 100).toFixed(2)}%;top:${(y / 165 * 100).toFixed(2)}%" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/></svg>` : ''}
        </div>
        <div class="weather-temperature">${metric(cur.temperature_2m)}°</div>
        <div class="weather-caption">${weatherDescription(cur.weather_code)}</div>
        <div class="weather-solar-times"><span>Восход ${clock(rise)}</span><span>Закат ${clock(set)}</span></div>
      </div>
      <div class="weather-data-panels">
        <div class="weather-data-panel"><span class="weather-panel-heading">Качество воздуха <svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/></svg></span><strong>${metric(aqi)}</strong><div class="weather-quality-row"><small>${quality}</small><div class="weather-aqi-scale">${hasAqi ? '<i style="left:' + Math.min(100, Math.max(0, aqi / 300 * 100)) + '%"></i>' : ''}</div></div></div>
        <div class="weather-data-panel"><span class="weather-panel-heading">Облачность <svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M7 19a5 5 0 1 1 1-10 6 6 0 1 1 10 10Z"/></svg></span><strong>${metric(cur.cloud_cover)}%</strong><div class="weather-quality-row"><small>${Number.isFinite(cur.cloud_cover) ? cur.cloud_cover <= 20 ? 'Ясное небо' : cur.cloud_cover <= 70 ? 'Переменная' : 'Облачно' : 'Нет данных'}</small><div class="weather-cloud-scale"><i style="width:${Number.isFinite(cur.cloud_cover) ? Math.min(100, Math.max(0, cur.cloud_cover)) : 0}%"></i></div></div></div>
      </div>
      <a class="weather-source" href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">Open-Meteo · CAMS</a>
    </section>`;
  }
  async function loadWeather(isRetry) {
    const request = ++weatherRequest;
    const weatherEl = document.getElementById('weatherWidget');
    let savedCity = lsSafe(() => localStorage.getItem('user_city'), null);
    if (!savedCity || !CITY_COORDS[savedCity]) {
      savedCity = 'Караганда';
      lsSafe(() => localStorage.setItem('user_city', savedCity));
    }

    if (!isRetry) weatherEl.textContent = savedCity + ' · …';
    try {
      const data = await cityWeather(savedCity, fetchDayWeatherDetails);
      if (request !== weatherRequest) return;
      const temp = Math.round(data.current.temperature_2m);
      weatherEl.textContent = `${savedCity} · ${temp > 0 ? '+' + temp : temp}°`;
    } catch (e) {
      if (request !== weatherRequest) return;
      if (!isRetry) {
        setTimeout(() => { if (request === weatherRequest) loadWeather(true); }, 4000);
        weatherEl.textContent = savedCity + ' · —°';
      } else {
        weatherEl.textContent = savedCity + ' · —°';
      }
    }
  }

  let pendingCity = 'Караганда';

  function renderCityList(filterText = '') {
    const list = document.getElementById('cityList');
    if (!list) return;
    const query = filterText.trim().toLowerCase();
    const names = Object.keys(CITY_COORDS).filter(name =>
      !query || name.toLowerCase().includes(query)
    );

    if (names.length === 0) {
      list.innerHTML = '<div class="city-list-empty">город не найден</div>';
      return;
    }

    list.innerHTML = names.map(name => `
      <button type="button" aria-pressed="${name === pendingCity}" class="city-list-item${name === pendingCity ? ' selected' : ''}" data-action="selectCityListItem('${name.replace(/'/g, "\\'")}')">
        ${name}
      </button>
    `).join('');
  }

  function filterCityList(value) { renderCityList(value); }

  function selectCityListItem(name) {
    haptic('light');
    pendingCity = name;
    renderCityList(document.getElementById('citySearchInput').value);
  }

  // Блокировка прокрутки фона, пока открыто модальное окно — иначе на
  // мобильных (особенно в Telegram WebView) свайп внутри списка городов
  // прокручивает страницу ПОД модалкой, а не сам список.
  let bodyScrollLockY = 0;
  function appScroller() {
    return document.querySelector('.app-wrapper') || document.scrollingElement;
  }
  function scrollAppTo(options) {
    const scroller = appScroller();
    if (scroller?.scrollTo) scroller.scrollTo(options);
  }
  function lockBodyScroll() {
    const scroller = appScroller();
    bodyScrollLockY = scroller?.scrollTop || 0;
    scroller?.classList.add('app-scroll-locked');
  }
  function unlockBodyScroll() {
    const scroller = appScroller();
    scroller?.classList.remove('app-scroll-locked');
    if (scroller) scroller.scrollTop = bodyScrollLockY;
  }

  function openCityModal() {
    haptic('light');
    const modal = document.getElementById('cityModal');
    const searchInput = document.getElementById('citySearchInput');
    pendingCity = lsSafe(() => localStorage.getItem('user_city'), null) || 'Караганда';
    searchInput.value = '';
    renderCityList('');
    modal.classList.add('active');
    lockBodyScroll();
  }

  function closeCityModal() {
    haptic('light');
    document.getElementById('cityModal').classList.remove('active');
    unlockBodyScroll();
  }

  function saveCityAndLoad() {
    if (pendingCity && CITY_COORDS[pendingCity]) {
      haptic('medium');
      lsSafe(() => localStorage.setItem('user_city', pendingCity));
      closeCityModal();
      loadWeather();
      dayOffWeatherCache = { city: null, data: null, timestamp: 0 };
      fillDayOffWeather();
    }
  }

  const ACCENT_THEMES = [
    { id: 'default', name: 'Стандартный', hex: '#9EBAC4', text: '#20353C' },
    { id: 'lime', name: 'Лайм', hex: '#A3E635', text: '#1F2937' },
    { id: 'emerald', name: 'Изумруд', hex: '#065F46', text: '#FFFFFF' },
    { id: 'burgundy', name: 'Бургунди', hex: '#7F1D1D', text: '#FFFFFF' },
    { id: 'coral', name: 'Коралл', hex: '#FF7F50', text: '#FFFFFF' },
    { id: 'plum', name: 'Слива', hex: '#6D28D9', text: '#FFFFFF' },
    { id: 'terracotta', name: 'Терракота', hex: '#C2410C', text: '#FFFFFF' }
  ];
  const ACCENT_CSS_PROPS = ['--accent', '--accent-text', '--accent-rgb', '--highlight-border', '--highlight-bg', '--progress-bg', '--accent-tint-strong', '--accent-tint-soft', '--accent-day', '--accent-night', '--background-tint-rgb', '--flame-start', '--flame-end', '--flame-ink'];
  let currentAccentId = 'default';
  let pendingAccentId = 'default';
  let accentBeforePreview = 'default';

  function accentGradientText(r, g, b) {
    const luminance = channels => channels.map(value => {
      const srgb = value / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
    }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    const start = luminance([r, g, b]);
    const end = luminance([r, g, b].map(value => Math.round(value + (255 - value) * 0.08)));
    const dark = luminance([23, 32, 39]);
    const darkContrast = (Math.min(start, end) + 0.05) / (dark + 0.05);
    const lightContrast = 1.05 / (Math.max(start, end) + 0.05);
    return darkContrast >= lightContrast ? '#172027' : '#FFFFFF';
  }

  function hexToRgbTriple(hex) {
    const clean = hex.replace('#', '');
    const bigint = parseInt(clean, 16);
    return { r: (bigint >> 16) & 255, g: (bigint >> 8) & 255, b: bigint & 255 };
  }

  function applyAccentTheme(id, persist = true) {
    const root = document.documentElement.style;
    if (id === 'default') {
      ACCENT_CSS_PROPS.forEach(prop => root.removeProperty(prop));
    } else {
      const theme = ACCENT_THEMES.find(t => t.id === id);
      if (!theme) return;
      const { r, g, b } = hexToRgbTriple(theme.hex);
      const rgbStr = `${r}, ${g}, ${b}`;
      const mix = (amount, target) => `rgb(${[r, g, b].map(value => Math.round(value + (target - value) * amount)).join(', ')})`;
      root.setProperty('--accent-day', mix(0.45, 0));
      root.setProperty('--accent-night', mix(0.55, 255));
      root.setProperty('--accent', 'var(--selected-accent)');
      root.setProperty('--accent-text', 'var(--selected-accent-text)');
      root.setProperty('--accent-rgb', rgbStr);
      root.setProperty('--background-tint-rgb', rgbStr);
      root.setProperty('--flame-start', theme.hex);
      root.setProperty('--flame-end', mix(0.08, 255));
      root.setProperty('--flame-ink', accentGradientText(r, g, b));
      root.setProperty('--highlight-border', 'var(--accent)');
      root.setProperty('--highlight-bg', `rgba(${rgbStr}, 0.08)`);
      root.setProperty('--progress-bg', `var(--line)`);
      root.setProperty('--accent-tint-strong', `rgba(${rgbStr}, 0.16)`);
      root.setProperty('--accent-tint-soft', `rgba(${rgbStr}, 0.06)`);
    }
    currentAccentId = id;
    if (persist) lsSafe(() => localStorage.setItem('user_accent', id));
  }

  function renderAccentSwatches() {
    const grid = document.getElementById('accentSwatchGrid');
    if (!grid) return;
    const colorThemes = ACCENT_THEMES.filter(t => t.id !== 'default');
    grid.innerHTML = colorThemes.map(t => `
      <button type="button" aria-pressed="${t.id === pendingAccentId}" class="accent-swatch${t.id === pendingAccentId ? ' selected' : ''}" style="background:${t.hex}; color:${t.text};" data-action="selectAccentSwatch('${t.id}')">
        <span class="accent-swatch-check"><svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m5 12 4 4L19 6"/></svg></span>
        <span class="accent-swatch-label">${t.name}</span>
        <span class="accent-swatch-hex">${t.hex}</span>
      </button>
    `).join('');

    const defaultBtn = document.getElementById('accentDefaultBtn');
    if (defaultBtn) {
      defaultBtn.classList.toggle('selected', pendingAccentId === 'default');
      defaultBtn.setAttribute('aria-pressed', String(pendingAccentId === 'default'));
    }
  }

  function selectAccentSwatch(id) {
    haptic('light');
    pendingAccentId = id;
    applyAccentTheme(id, false);
    renderAccentSwatches();
  }

  function saveAccentTheme() {
    haptic('medium');
    applyAccentTheme(pendingAccentId);
    accentBeforePreview = pendingAccentId;
    closeAccentModal();
  }

  function openAccentModal() {
    haptic('light');
    accentBeforePreview = currentAccentId;
    pendingAccentId = currentAccentId;
    renderAccentSwatches();
    document.getElementById('accentModal').classList.add('active');
    lockBodyScroll();
  }

  function closeAccentModal() {
    haptic('light');
    applyAccentTheme(accentBeforePreview, false);
    document.getElementById('accentModal').classList.remove('active');
    unlockBodyScroll();
  }

  const contentAnimations = new WeakMap();
  function swapContent(container, html, animate = true, onInserted) {
    // Commit synchronously: an old transition can never overwrite newer data.
    contentAnimations.get(container)?.cancel();
    contentAnimations.delete(container);
    container.classList.remove('content-hidden');
    const firstResults = !!container.querySelector?.('.content-loading') && !html.includes('content-loading');
    container.innerHTML = html;
    if (onInserted) onInserted();
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if ((animate || firstResults) && !document.hidden && !reduced && container.animate) {
      if (window.unilinkMotion?.cascade?.(container)) return;
      const transition = container.animate([
        { opacity: 0, transform: 'translateY(6px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ], { duration: 240, easing: 'cubic-bezier(.16,1,.3,1)' });
      contentAnimations.set(container, transition);
    }
  }

  function updateDayIndicator() {
    const activeBtn = document.querySelector('.day-btn.active');
    const indicator = document.getElementById('dayIndicator');
    const daysGrid = document.getElementById('daysGrid');
    if (activeBtn && indicator && daysGrid.style.display !== 'none') {
      indicator.style.width = activeBtn.offsetWidth + 'px';
      indicator.style.height = activeBtn.offsetHeight + 'px';
      indicator.style.top = activeBtn.offsetTop + 'px';
      indicator.style.transform = `translateX(${activeBtn.offsetLeft - indicator.offsetLeft}px)`;
      indicator.style.opacity = '1';
    } else if (indicator) {
      indicator.style.opacity = '0';
    }
  }

  function initIndicatorsNoAnim() {
    const dayIndicator = document.getElementById('dayIndicator');
    dayIndicator.style.transition = 'none';
    updateDayIndicator();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        dayIndicator.style.transition = '';
      });
    });
  }

  function updateTabIndicator() {
    const active = document.querySelector('.bottom-tab-btn.active');
    const ind = document.getElementById('tabIndicator');
    if (!active || !ind) return;
    ind.style.width = active.offsetWidth + 'px';
    ind.style.height = active.offsetHeight + 'px';
    ind.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
    ind.style.opacity = '1';
  }

  function initTabIndicatorNoAnim() {
    const ind = document.getElementById('tabIndicator');
    if (!ind) return;
    ind.style.transition = 'none';
    updateTabIndicator();
    requestAnimationFrame(() => requestAnimationFrame(() => { ind.style.transition = ''; }));
  }

  window.addEventListener('resize', () => {
    updateDayIndicator();
    updateTabIndicator();
  });

  let SCHEDULE = {};

  let LESSON_TIMES = {
    '1': { start: '09:00', end: '10:45' },
    '2': { start: '10:55', end: '12:40' },
    '3': { start: '13:10', end: '14:55' },
    '4': { start: '15:05', end: '16:50' },
    '5': { start: '17:00', end: '18:45' }
  };

  function timeToMins(timeStr) {
    const [h, m] = timeStr.split(':').map(Number);
    return h * 60 + m;
  }

  function dayHasClasses(dayName) {
    return Array.isArray(SCHEDULE[dayName]) && SCHEDULE[dayName].length > 0;
  }

  const WEEKDAY_ORDER = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];

  // Platonus присылает корпус и номер аудитории отдельными полями
  // (building/auditory) — склеиваем их для отображения в одном месте.
  function formatRoomLabel(item) {
    if (!item) return '';
    const room = item.room || '';
    const building = item.building || '';
    if (building && room) return `${building}, ауд. ${room}`;
    if (building) return building;
    if (room) return `ауд. ${room}`;
    return '';
  }

  // Раньше эта подсказка бегала по календарю вперёд на несколько дней,
  // угадывая тип недели (числитель/знаменатель) через getWeekType(). Теперь
  // мы вообще не храним чужие недели локально — SCHEDULE содержит только ту
  // неделю, что реально запрошена у Platonus, поэтому подсказка ищет
  // ближайшую пару просто среди оставшихся дней ЭТОЙ ЖЕ загруженной недели.
  function getUpcomingHintInLoadedWeek(afterDayName) {
    const startIdx = WEEKDAY_ORDER.indexOf(afterDayName);
    for (let idx = startIdx + 1; idx < WEEKDAY_ORDER.length; idx++) {
      const dayName = WEEKDAY_ORDER[idx];
      const lessons = (SCHEDULE[dayName] || [])
        .slice()
        .sort((a, b) => parseInt(a.пара, 10) - parseInt(b.пара, 10));
      if (lessons.length > 0) {
        const first = lessons[0];
        const t = LESSON_TIMES[first.пара];
        const timeStr = t ? t.start : '?';
        const shortDay = getShortDayName(dayName) || dayName;
        return `<strong>${escapeHtml(first.sub)}</strong> — ${escapeHtml(shortDay)}, ${escapeHtml(timeStr)}, ${escapeHtml(formatRoomLabel(first))}`;
      }
    }
    if (browsedWeekInfo?.week >= (window.unilinkScheduleDates?.maxWeeks ?? 15)) return 'На этой неделе пар больше нет';
    return 'на этой неделе пар больше нет — глянь следующую неделю стрелкой сверху';
  }

  function weatherSkeletonHtml() {
    return `
      <div class="weather-skeleton">
        <div class="weather-skeleton-row">
          <div class="weather-skeleton-block" style="width:60px; height:24px;"></div>
          <div class="weather-skeleton-block" style="width:90px; height:18px;"></div>
        </div>
        <div class="weather-skeleton-row">
          <div class="weather-skeleton-block" style="width:100px; height:12px;"></div>
          <div class="weather-skeleton-block" style="width:60px; height:12px;"></div>
        </div>
      </div>
    `;
  }

  function dayOffWeatherPanel() {
    return `<div class="day-off-weather" id="dayOffWeatherDetail">${weatherSkeletonHtml()}</div>`;
  }

  function buildDayOffScreen(dayName, archived = false) {
    if (archived) return `<div class="notice-panel"><div class="notice-title">${escapeHtml(dayName)}: пар нет</div></div>`;
    const hint = getUpcomingHintInLoadedWeek(dayName);
    const isActuallyToday = dayName === realTodayName && isViewingTrueCurrentWeek();
    const title = isActuallyToday ? 'Сегодня без пар' : `${dayName}: пар нет`;
    return `
      <div class="notice-panel">
        <span class="notice-eyebrow">нет занятий</span>
        <div class="notice-title">${title}</div>
        ${dayOffWeatherPanel()}
        <div class="notice-divider"></div>
        <div class="notice-hint">
          <span class="notice-hint-label">ближайшая пара</span>
          ${hint}
        </div>
      </div>
    `;
  }

  let currentSection = 'schedule';
  let selectedDay = 'Понедельник';
  let selectedUmkdSubject = null;
  let realTodayName = 'Понедельник';

  // Неделя, которую пользователь сейчас просматривает (то, что реально
  // загружено в SCHEDULE прямо сейчас) — обновляется стрелками ←/→.
  let browsedWeekInfo = null; // { studyYear, term, week } — week как прислал Platonus
  // Настоящая текущая неделя по Platonus, зафиксированная один раз при
  // входе — по ней решаем, можно ли показывать "идёт пара сейчас" и когда
  // показывать кнопку "сегодня".
  let trueCurrentWeekInfo = null;
  let trueCurrentSchedule = {};
  let trueCurrentLessonTimes = {};

  function isViewingTrueCurrentWeek() {
    return !!(browsedWeekInfo && trueCurrentWeekInfo &&
      browsedWeekInfo.studyYear === trueCurrentWeekInfo.studyYear &&
      browsedWeekInfo.term === trueCurrentWeekInfo.term &&
      browsedWeekInfo.week === trueCurrentWeekInfo.week);
  }

  const DAY_NAMES_BY_INDEX = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];

  function timetableNow(now = new Date()) {
    const date = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())).toISOString().slice(0, 10);
    return { date, dayIndex: now.getDay(), day: DAY_NAMES_BY_INDEX[now.getDay()],
      minutes: now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60 };
  }

  function visibleWeekMatchesToday(now) {
    if (!browsedWeekInfo) return false;
    const { studyYear, term, week } = browsedWeekInfo;
    const entry = weekScheduleCache[weekCacheKey(studyYear, term, week)];
    const calendar = window.unilinkScheduleDates;
    const dates = (entry?.semesterStart && calendar?.dates(entry.semesterStart, week))
      || calendar?.forStudent(platonusStudent, browsedWeekInfo);
    if (!dates) return !scheduleLoadFailed && isViewingTrueCurrentWeek();
    return dates[(now.dayIndex + 6) % 7].toISOString().slice(0, 10) === now.date
      && (!entry?.semesterEnd || now.date <= entry.semesterEnd) && (!entry?.semesterStart || now.date >= entry.semesterStart);
  }

  function detectToday(resetSelected = false) {
    realTodayName = timetableNow().day;
    if (resetSelected) selectedDay = realTodayName;

    document.querySelectorAll('.day-btn.is-today').forEach(button => button.classList.remove('is-today'));
    if (userNavigatedWeek && (schedulePhase()?.kind === 'break' || !isViewingTrueCurrentWeek())) return;
    const shortName = getShortDayName(realTodayName);
    if (shortName) {
      const todayBtnEl = document.getElementById(`btn-${shortName}`);
      if (todayBtnEl) todayBtnEl.classList.add('is-today');
    }
  }

  function getShortDayName(fullDay) {
    const shortNames = {
      'Понедельник': 'ПН', 'Вторник': 'ВТ', 'Среда': 'СР', 'Четверг': 'ЧТ',
      'Пятница': 'ПТ', 'Суббота': 'СБ', 'Воскресенье': 'ВС'
    };
    return shortNames[fullDay] || null;
  }

  // В семестре Platonus обычно 15 недель (как в выпадающем списке "НЕДЕЛИ"
  // на самом сайте) — используем как верхнюю границу для стрелок.
  const MAX_TERM_WEEKS = window.unilinkScheduleDates?.maxWeeks ?? 15;

  let weekStepBusy = false;

  // Показываем номер недели как есть — он уже 1-в-1 совпадает с тем, что
  // показывает выпадающий список "НЕДЕЛИ" на platonus.kstu.kz.
  function updateWeekStepperUI() {
    const label = document.getElementById('weekStepLabel');
    const prevBtn = document.getElementById('weekPrevBtn');
    const nextBtn = document.getElementById('weekNextBtn');
    if (!label) return;
    const phase = window.unilinkScheduleDates?.phase && schedulePhase();
    updatePeriodPicker(phase);
    if (phase?.kind === 'break' && !userNavigatedWeek) {
      label.textContent = 'Эта неделя';
      label.classList.add('is-current');
      window.unilinkScheduleDates.showCurrentDates(phase.today);
      if (prevBtn) prevBtn.disabled = weekStepBusy || !phase.lastWeek || !platonusStudent;
      if (nextBtn) nextBtn.disabled = true;
      return;
    }
    if (browsedWeekInfo && browsedWeekInfo.week !== undefined && browsedWeekInfo.week !== null) {
      const displayWeek = browsedWeekInfo.week;
      label.textContent = `Неделя ${displayWeek}`;
      label.classList.toggle('is-current', phase?.kind !== 'break' && isViewingTrueCurrentWeek());
      if (prevBtn) prevBtn.disabled = weekStepBusy || !adjacentWeek(-1, phase);
      if (nextBtn) nextBtn.disabled = weekStepBusy || !adjacentWeek(1, phase);
    } else {
      label.textContent = 'Неделя —';
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = true;
    }
    const info = browsedWeekInfo;
    const entry = info && weekScheduleCache[weekCacheKey(info.studyYear, info.term, info.week)];
    window.unilinkScheduleDates?.render({weekInfo:info,student:platonusStudent,semesterStart:entry?.semesterStart,
      calendar:()=>window.univerAcademic.loadCalendar({student:platonusStudent,fetch:platonusFetch})});
  }

  let weekNavigationId = 0;
  function adjacentWeek(delta, phase) {
    const {studyYear, term, week} = browsedWeekInfo;
    const entry = weekScheduleCache[weekCacheKey(studyYear, term, week)];
    const limit = phase?.studyYear === studyYear && phase.term === term ? phase.lastWeek ?? MAX_TERM_WEEKS : MAX_TERM_WEEKS;
    const weeks = window.unilinkScheduleDates?.weekNumbers?.(entry?.weeks);
    if (weeks?.length) return delta > 0 ? weeks.find(n => n > week && n <= limit) : weeks.filter(n => n < week).at(-1);
    const next = Number(week) + delta;
    return next >= 1 && next <= limit ? next : null;
  }

  function fillScheduleTerms(year, selected) {
    const select = document.getElementById('scheduleTerm');
    const terms = window.unilinkScheduleDates.periods()[year] || [];
    const options = terms.map(term => new Option(term < 0 ? `Доп. период ${-term}` : `${term} семестр`, term));
    if (selected == null) {
      const placeholder = new Option('Выберите период', '');
      placeholder.disabled = true;
      options.unshift(placeholder);
    }
    select.replaceChildren(...options);
    select.value = selected == null ? '' : String(selected);
    document.getElementById('schedulePeriodApply').disabled = !select.value;
  }

  function updatePeriodPicker(phase) {
    const periods = window.unilinkScheduleDates?.periods?.();
    if (!periods) return;
    const button = document.getElementById('scheduleFilterLaunch');
    const years = Object.keys(periods).sort().reverse();
    button.disabled = !years.length || !platonusStudent?.studentID || weekStepBusy;
    const filtered = userNavigatedWeek && (phase?.kind === 'break' || !isViewingTrueCurrentWeek());
    button.classList.toggle('is-filtered', filtered);
    // A background refresh must not overwrite a selection in the open dialog.
    if (button.disabled || document.getElementById('schedulePeriod').open) return;
    const year = document.getElementById('scheduleYear');
    const current = browsedWeekInfo || phase;
    const selectedYear = periods[current?.studyYear] ? current.studyYear : Number(years[0]);
    const auto = phase?.kind === 'break' && !userNavigatedWeek;
    year.replaceChildren(...years.map(y => new Option(`${y}–${Number(y)+1}`, y)));
    year.value = String(selectedYear);
    const selectedTerm = !auto && selectedYear === current?.studyYear && periods[selectedYear].includes(current.term)
      ? current.term : null;
    fillScheduleTerms(selectedYear, selectedTerm);
  }

  function changeScheduleYear() {
    const year = document.getElementById('scheduleYear');
    fillScheduleTerms(Number(year.value), null);
  }

  async function applySchedulePeriod() {
    const year = Number(document.getElementById('scheduleYear').value);
    const value = document.getElementById('scheduleTerm').value;
    const term = Number(value);
    if (!value || weekStepBusy || !platonusStudent?.studentID || !window.unilinkScheduleDates.periods()[year]?.includes(term)) return;
    document.getElementById('schedulePeriod').close();
    const phase = schedulePhase();
    const current = phase?.kind === 'lessons' && phase.studyYear === year && phase.term === term;
    if (current && trueCurrentWeekInfo?.studyYear === year && trueCurrentWeekInfo.term === term && trueCurrentWeekInfo.week === phase.week) {
      jumpToToday();
      return;
    }
    await openScheduleWeek(year, term, current ? phase.week : 1);
  }

  function initScheduleFilter() {
    const dialog = document.getElementById('schedulePeriod');
    const launch = document.getElementById('scheduleFilterLaunch');
    const apply = document.getElementById('schedulePeriodApply');
    const close = () => window.unilinkMotion ? window.unilinkMotion.closeDialog(dialog) : dialog.close();
    launch.addEventListener('click', () => {
      updatePeriodPicker(schedulePhase());
      if (!launch.disabled) dialog.showModal();
    });
    document.getElementById('schedulePeriodClose').addEventListener('click', close);
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
    });
    document.getElementById('scheduleYear').addEventListener('change', changeScheduleYear);
    document.getElementById('scheduleTerm').addEventListener('change', event => {
      apply.disabled = !event.target.value;
    });
    apply.addEventListener('click', applySchedulePeriod);
    document.getElementById('schedulePeriodReset').addEventListener('click', () => {
      dialog.close();
      jumpToToday();
    });
  }

  // Тихо обновляет неделю в фоне (без спиннера): если пользователь всё ещё
  // смотрит именно эту неделю к моменту ответа — подменяет экран свежими
  // данными; если он уже успел уйти на другую неделю — просто обновляет кэш
  // про запас и ничего на экране не трогает.
  async function refreshWeekInBackground(studyYear, term, week) {
    const generation = authGeneration;
    try {
      const entry = await requestWeekEntry(studyYear, term, week);
      if (generation !== authGeneration) return;
      cacheWeekEntry(entry);

      const stillViewingThisWeek = browsedWeekInfo
        && browsedWeekInfo.studyYear === studyYear
        && browsedWeekInfo.term === term
        && browsedWeekInfo.week === week;

      if (stillViewingThisWeek) {
        applyWeekCacheEntry(entry);
        detectToday();
        updateStatusBarAndLive();
        updateWeekStepperUI();
        renderSchedule(false);
      }
      saveCachedStudentData();
    } catch (e) {
      // тихо игнорируем — у пользователя и так уже показана кэшированная неделя
    }
  }

  // Стрелки ←/→: сначала смотрим, нет ли этой недели уже в кэше (память,
  // затем CloudStorage) — если есть, показываем МГНОВЕННО без ожидания сети,
  // а свежую версию всё равно тихо подгружаем и подменяем в фоне. Сетевой
  // спиннер показываем, только если недели вообще нигде нет в кэше.
  async function stepWeek(delta) {
    if (weekStepBusy || !platonusStudent || ![-1,1].includes(delta)) return;
    const phase = window.unilinkScheduleDates?.phase && schedulePhase();
    const fromWeather = phase?.kind === 'break' && !userNavigatedWeek;
    if (fromWeather ? delta !== -1 || !phase.lastWeek : !browsedWeekInfo) return;
    const next = fromWeather ? phase.lastWeek : adjacentWeek(delta, phase);
    if (!next) return;
    const {studyYear, term} = fromWeather ? phase : browsedWeekInfo;
    return openScheduleWeek(studyYear, term, next);
  }

  async function openScheduleWeek(studyYear, term, week) {
    haptic('light');
    const generation = authGeneration;
    const navigation = ++weekNavigationId;
    const active = () => generation === authGeneration && navigation === weekNavigationId;
    const key = weekCacheKey(studyYear, term, week);
    const status = document.getElementById('schedulePeriodStatus');
    status.textContent = '';
    weekStepBusy = true;
    updateWeekStepperUI();
    try {
      let entry = weekScheduleCache[key] || await loadPersistedWeekEntry(key);
      if (!active()) return;
      const cached = !!entry;
      const online = navigator.onLine !== false && !offlineStudyMode;
      if (!entry) {
        if (!online) {
          status.textContent = 'Эта неделя не сохранена. Подключитесь к интернету.';
          return;
        }
        status.textContent = 'Загружаем расписание…';
        entry = await requestWeekEntry(studyYear, term, week);
        if (!active()) return;
        cacheWeekEntry(entry);
        status.textContent = '';
      }
      userNavigatedWeek = true;
      applyWeekCacheEntry(entry);
      detectToday();
      updateStatusBarAndLive();
      renderSchedule();
      if (cached && online) refreshWeekInBackground(studyYear, term, week);
      if (!cached) saveCachedStudentData();
    } catch (err) {
      if (!active()) return;
      status.textContent = 'Не удалось загрузить расписание. Повторите выбор.';
      console.error('Failed to load week', err);
    } finally {
      if (active()) {
        weekStepBusy = false;
        updateWeekStepperUI();
      }
    }
  }

  function updateStatusBarAndLive() {
    const statusText = document.getElementById('weekStatusText');
    const badgeEl = document.getElementById('liveLessonBadge');
    const todayBtn = document.getElementById('todayBtn');

    const now = timetableNow();
    const phase = window.unilinkScheduleDates?.phase && schedulePhase();
    if (phase?.kind === 'break') {
      const today = !userNavigatedWeek && selectedDay === DAY_NAMES_BY_INDEX[new Date(phase.today).getUTCDay()];
      statusText.innerHTML = `<span class="masthead-eyebrow">${today ? 'Сегодня' : ''}</span><span class="masthead-headline">${selectedDay}</span>`;
      badgeEl.textContent = userNavigatedWeek ? 'Выбранная неделя' : 'Занятий нет';
      badgeEl.classList.remove('pulse-live');
      todayBtn.style.display = today ? 'none' : 'flex';
      return;
    }
    const viewingTrueCurrent = visibleWeekMatchesToday(now);
    const isTodaySelected = selectedDay === realTodayName && viewingTrueCurrent;
    todayBtn.style.display = isTodaySelected ? 'none' : 'flex';

    statusText.innerHTML = `<span class="masthead-eyebrow">${isTodaySelected ? 'Сегодня' : ''}</span><span class="masthead-headline">${selectedDay}</span>`;
    if (userNavigatedWeek && (trueCurrentWeekInfo?.studyYear !== browsedWeekInfo?.studyYear
        || trueCurrentWeekInfo?.term !== browsedWeekInfo?.term)) {
      badgeEl.textContent = 'Выбранная неделя';
      badgeEl.classList.remove('pulse-live');
      return;
    }

    // "Идёт пара сейчас" всегда считаем по настоящей текущей неделе
    // (trueCurrentSchedule), а не по той, что сейчас просматривается
    // стрелками — иначе бейдж наврёт, если пользователь ушёл смотреть
    // другую неделю.
    if (!viewingTrueCurrent && (scheduleLoadFailed || !trueCurrentWeekInfo && platonusSession)) {
      const status = browsedWeekInfo ? 'Сохранённое расписание' : 'Расписание недоступно';
      badgeEl.innerHTML = scheduleLoadFailed ? `<span class="live-dot"></span><span>${status}</span>` : loadingHtml('Расписание загружается', true);
      badgeEl.classList.remove('pulse-live');
      return;
    }

    // Когда открыта текущая неделя, плашка считается по ТЕМ ЖЕ данным, что и список
    // пар ниже (иначе они могут разойтись). На другой неделе берём снимок текущей.
    const liveSrc = viewingTrueCurrent
      ? { schedule: SCHEDULE, times: LESSON_TIMES }
      : { schedule: trueCurrentSchedule, times: trueCurrentLessonTimes };
    const timeOf = (para) => liveSrc.times[para] || LESSON_TIMES[para];

    const todayLessons = liveSrc.schedule[realTodayName] || [];
    if (todayLessons.length === 0) {
      badgeEl.innerHTML = `<span class="live-dot"></span><span>сегодня без пар</span>`;
      badgeEl.classList.remove('pulse-live');
      return;
    }

    const currentMins = now.minutes;

    let currentParaNum = null;
    let nextParaInfo = null;

    for (const item of todayLessons) {
      const t = timeOf(item.пара);
      if (!t) continue;
      const startMins = timeToMins(t.start);
      const endMins = timeToMins(t.end);

      if (currentMins >= startMins && currentMins < endMins) {
        currentParaNum = item.пара;
        break;
      } else if (currentMins < startMins) {
        if (!nextParaInfo) nextParaInfo = { num: item.пара, start: t.start };
      }
    }

    if (currentParaNum) {
      const t = timeOf(currentParaNum);
      const endMins = timeToMins(t.end);
      const leftMins = Math.ceil(endMins - currentMins);
      badgeEl.innerHTML = `<span class="live-dot"></span><span>${scheduleLoadFailed ? 'По сохранённому расписанию: ' : ''}идёт пара №${currentParaNum} — ещё ${leftMins} мин</span>`;
    } else if (nextParaInfo) {
      badgeEl.innerHTML = `<span class="live-dot"></span><span>далее — пара №${nextParaInfo.num} в ${nextParaInfo.start}</span>`;
    } else {
      badgeEl.innerHTML = `<span class="live-dot"></span><span>пары на сегодня закончены</span>`;
    }
    badgeEl.classList.toggle('pulse-live', !!currentParaNum);
  }

  function jumpToToday() {
    haptic('light');
    weekNavigationId++;
    weekStepBusy = false;
    document.getElementById('schedulePeriodStatus').textContent = '';
    userNavigatedWeek = false;
    if (currentSection !== 'schedule') switchSection('schedule');
    if (trueCurrentWeekInfo && !isViewingTrueCurrentWeek()) {
      SCHEDULE = trueCurrentSchedule;
      LESSON_TIMES = trueCurrentLessonTimes;
      browsedWeekInfo = { ...trueCurrentWeekInfo };
    }
    detectToday();
    updateWeekStepperUI();
    selectDay(realTodayName, null, true);
  }

  const refreshingTabs = new Set();
  async function tapTab(section) {
    window.unilinkUpdates?.check(true);
    if (section === 'chat') window.univerChat?.showInbox?.();
    if (section !== currentSection) { switchSection(section); return; }
    if (refreshingTabs.has(section)) return;
    refreshingTabs.add(section);
    const button = document.getElementById('section-' + section);
    const generation = authGeneration;
    button.setAttribute('aria-busy', 'true');
    haptic('light');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) button.classList.add('tab-refreshing');
    if (section !== 'chat') scrollAppTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
    try {
      const refreshData = async () => {
        if (section === 'chat') { await window.univerChat?.refreshNow(); return; }
        if (section === 'grades') {
          await refreshGrades(true);
        } else if (section === 'schedule' && window.unilinkScheduleDates?.phase && schedulePhase()?.kind === 'break' && !userNavigatedWeek) {
          await loadLiveStudentData();
        } else if (section === 'schedule' && browsedWeekInfo && platonusStudent) {
          const { studyYear, term, week } = browsedWeekInfo;
          await refreshWeekInBackground(studyYear, term, week);
        } else {
          await loadLiveStudentData();
        }
        if (generation === authGeneration && currentSection === section) renderCurrentSection();
      };
      await refreshData();
    } catch (error) {
      // Keep the last rendered data; each loader presents its own failure state.
    } finally {
      refreshingTabs.delete(section);
      button.classList.remove('tab-refreshing');
      button.removeAttribute('aria-busy');
    }
  }

  function switchSection(section) {
    if (offlineStudyMode && ['chat','calendar','transcript','umkd'].includes(section)) return;
    window.unilinkUpdates?.check(true);
    if (section === currentSection) return;
    haptic('light');
    currentSection = section;
    window.univerAcademic?.onSection(section);

    document.querySelectorAll('.bottom-tab-btn').forEach(btn => {
      btn.classList.remove('active', 'tab-refreshing');
    });
    const profileChild = ['umkd', 'exams', 'calendar', 'transcript'].includes(section);
    const activeBtn = document.getElementById(`section-${profileChild ? 'profile' : section}`);
    activeBtn.classList.add('active');
    updateTabIndicator();

    document.getElementById('sectionSchedule').style.display = section === 'schedule' ? 'block' : 'none';
    document.getElementById('sectionUmkd').style.display = section === 'umkd' ? 'block' : 'none';
    document.getElementById('sectionExams').style.display = section === 'exams' ? 'block' : 'none';
    document.getElementById('sectionGrades').style.display = section === 'grades' ? 'block' : 'none';
    document.getElementById('sectionProfile').style.display = section === 'profile' ? 'block' : 'none';
    document.getElementById('sectionChat').style.display = section === 'chat' ? 'block' : 'none';
    document.getElementById('sectionCalendar').style.display = section === 'calendar' ? 'block' : 'none';
    document.getElementById('sectionTranscript').style.display = section === 'transcript' ? 'block' : 'none';
    if (section === 'chat') scrollAppTo({ top: 0, behavior: 'instant' });
    // Chat must measure its height after its section becomes visible.
    if (window.univerChat) window.univerChat.onSection(section);

    if (section === 'schedule') {
      renderSchedule(false);
      updateStatusBarAndLive();
      requestAnimationFrame(() => requestAnimationFrame(updateDayIndicator));
    } else if (section === 'umkd') {
      renderUmkdSubjects(false);
    } else if (section === 'exams') {
      renderExams(false);
    } else if (section === 'grades') {
      renderGrades(false);
    } else if (section === 'profile') {
      renderProfile(false);
    } else if (['calendar', 'transcript'].includes(section)) {
      openAcademicSection(section);
    }
    refreshVisibleAcademicData();
    const sectionIDs = {schedule:'sectionSchedule',grades:'sectionGrades',profile:'sectionProfile',chat:'sectionChat',umkd:'sectionUmkd',exams:'sectionExams',calendar:'sectionCalendar',transcript:'sectionTranscript'};
    window.unilinkMotion?.enter(document.getElementById(sectionIDs[section]));
  }

  function selectDay(dayName, btnElement, force = false) {
    if (!force && dayName === selectedDay) return;
    if (!force) haptic('light');
    const previousDay = selectedDay;
    selectedDay = dayName;
    document.querySelectorAll('.day-btn').forEach(b => b.classList.remove('active'));
    if (btnElement) {
      btnElement.classList.add('active');
    } else {
      const shortName = getShortDayName(dayName);
      const targetBtn = shortName ? document.getElementById(`btn-${shortName}`) : null;
      if (targetBtn) targetBtn.classList.add('active');
    }
    updateDayIndicator();
    renderSchedule(false);
    if (!force) window.unilinkMotion?.day(document.getElementById('scheduleContainer'), previousDay, dayName);
    updateStatusBarAndLive();
  }

  let lastRenderedScreenKey = '';

  function lessonParts(item) {
    const title = String(item.sub || '');
    // Older cached schedules only contain the combined title.
    const legacy = title.match(/^(.*)\s+\(([^()]+)\)$/);
    const name = item.subjectTitle || (legacy ? legacy[1] : title);
    const type = item.lessonType ?? (legacy ? legacy[2] : '');
    return { name, type };
  }
  // A snapshot of the displayed week, independent of live-day/finished screens.
  function getScheduleShareSnapshot() {
    if ((!platonusSession && !offlineStudyMode) || !browsedWeekInfo || weekStepBusy) return null;
    if (!userNavigatedWeek && schedulePhase()?.kind === 'break') return null;
    return {
      day: selectedDay,
      week: browsedWeekInfo.week,
      year: browsedWeekInfo.studyYear,
      term: browsedWeekInfo.term,
      group: studentGroup(platonusStudent || {}),
      lessons: (SCHEDULE[selectedDay] || []).slice()
        .sort((a, b) => parseInt(a.пара, 10) - parseInt(b.пара, 10))
        .map(item => ({ ...lessonParts(item), teacher: item.teacher || '',
          room: formatRoomLabel(item), start: LESSON_TIMES[item.пара]?.start || '—',
          end: LESSON_TIMES[item.пара]?.end || '—' }))
    };
  }
  function lessonTitleHtml(item) {
    return '<span class="lesson-subject-wrap">' + escapeHtml(lessonParts(item).name) + '</span>';
  }
  function lessonTypeHtml(item) {
    const type = lessonParts(item).type;
    return type ? '<span class="lesson-type-name">' + escapeHtml(type) + '</span>' : '';
  }

  function renderSchedule(animate = true) {
    const container = document.getElementById('scheduleContainer');
    const phase = window.unilinkScheduleDates?.phase && schedulePhase();
    const weatherOnly = phase?.kind === 'break' && !userNavigatedWeek;
    document.getElementById('sectionSchedule')?.classList?.toggle('weather-only', weatherOnly);
    if (weatherOnly) {
      updateWeekStepperUI();
      lastRenderedScreenKey = 'weather';
      swapContent(container, dayOffWeatherPanel(), animate, fillDayOffWeather);
      return;
    }
    if (phase?.kind === 'lessons' && browsedWeekInfo && !userNavigatedWeek
      && (phase.studyYear !== browsedWeekInfo.studyYear || phase.term !== browsedWeekInfo.term || phase.week !== browsedWeekInfo.week)) {
      const message = offlineStudyMode ? 'Расписание текущей недели ещё не сохранено.'
        : scheduleLoadFailed ? 'Не удалось загрузить текущую учебную неделю.' : '';
      swapContent(container, message ? `<div class="notice-panel">${message} <button class="back-link" data-action="retryLiveLoad()">Повторить</button></div>`
        : loadingHtml('Расписание текущей недели загружается'), animate);
      return;
    }
    if (offlineStudyMode && !browsedWeekInfo) {
      swapContent(container, '<div class="notice-panel">Расписание ещё не сохранено. Открой его при подключении к интернету.</div>', animate);
      return;
    }

    // Пока расписание не пришло, не показываем «пар нет» — это было бы неправдой.
    if (!browsedWeekInfo && platonusSession) {
      if (!scheduleLoadFailed) { swapContent(container, loadingHtml('Расписание загружается'), animate); return; }
      const code = scheduleLoadError?.code;
      const forbidden = /^request_failed: platonus_bad_status \| 403 \| schedule_(initial|calculate)$/.exec(scheduleLoadError?.message || '');
      const hint = code === 'login_rate_limit' ? 'Достигнут лимит восстановления входа. Повтори через несколько минут.'
        : code === 'platonus_unreachable' ? 'Platonus не отвечает на запрос восстановления входа.'
        : code === 'platonus_bad_response' ? 'Platonus вернул неожиданный ответ при восстановлении входа.'
        : ['security_not_configured', 'session_server_unavailable'].includes(code) ? 'Сервер uniq. не смог восстановить вход.'
        : scheduleLoadError?.message === 'session_check_unavailable' ? 'Не удалось восстановить сессию Platonus.'
        : forbidden ? `Platonus отклонил ${forbidden[1] === 'initial' ? 'запрос текущей недели' : 'запрос списка пар'} (403).`
        : 'Не удалось получить данные из Platonus.';
      swapContent(container, `
        <div class="notice-panel">
          <div class="notice-title">Не удалось загрузить расписание</div>
          <div class="notice-hint">${hint} <button class="back-link" data-action="retryLiveLoad()">Повторить</button></div>
        </div>
      `, animate);
      return;
    }

    // Никакой фильтрации по числителю/знаменателю — SCHEDULE уже содержит
    // ровно то, что Platonus прислал для запрошенной недели.
    const lessons = (SCHEDULE[selectedDay] || [])
      .slice()
      .sort((a, b) => parseInt(a.пара, 10) - parseInt(b.пара, 10));

    const weekKey = browsedWeekInfo ? `${browsedWeekInfo.studyYear}-${browsedWeekInfo.term}-${browsedWeekInfo.week}` : 'no-week';
    const now = timetableNow();
    const isViewingLiveToday = phase?.kind !== 'break' && selectedDay === now.day && visibleWeekMatchesToday(now);

    if (lessons.length === 0) {
      const screenKey = `${selectedDay}|${weekKey}|off`;
      lastRenderedScreenKey = screenKey;
      const otherPeriod = phase && (phase.kind === 'break' || phase.studyYear !== browsedWeekInfo?.studyYear || phase.term !== browsedWeekInfo?.term);
      const html = buildDayOffScreen(selectedDay, otherPeriod);
      swapContent(container, html, animate, otherPeriod ? undefined : fillDayOffWeather);
      return;
    }

    const screenKey = `${selectedDay}|${weekKey}|schedule`;
    const animateCardsEntrance = screenKey !== lastRenderedScreenKey;
    lastRenderedScreenKey = screenKey;

    const currentMins = now.minutes;
    let activeParaNow = null;
    let progressPercent = 0;

    const showLiveProgress = isViewingLiveToday;
    if (showLiveProgress) {
      for (const item of lessons) {
        const t = LESSON_TIMES[item.пара];
        if (t?.start && t.end) {
          const startMins = timeToMins(t.start);
          const endMins = timeToMins(t.end);
          if (currentMins >= startMins && currentMins < endMins) {
            activeParaNow = item.пара;
            const totalDuration = endMins - startMins;
            const elapsed = currentMins - startMins;
            progressPercent = Math.min(100, Math.max(0, (elapsed / totalDuration) * 100));
            break;
          }
        }
      }
    }

    let rowsHtml = '';
    lessons.forEach((item, index) => {
      const isActive = (item.пара === activeParaNow);
      let rowClass = isActive ? 'list-row is-live' : 'list-row';
      let rowStyle = '';
      if (animateCardsEntrance) {
        rowClass += ' row-enter';
        rowStyle = ` style="animation-delay: ${Math.min(index, 6) * 0.05}s;"`;
      }

      let progressBarHtml = '';
      if (isActive) {
        progressBarHtml = `
          <div class="lesson-progress-container">
            <div class="lesson-progress-bar" style="width: ${progressPercent}%"></div>
          </div>
        `;
      }

      const t = LESSON_TIMES[item.пара];
      const startTime = t ? t.start : '?';
      const endTime = t ? t.end : '?';

      rowsHtml += `
        <div class="lesson-event${isActive ? ' is-current' : ''}">
          <div class="row-index" aria-label="${escapeHtml(startTime)} — ${escapeHtml(endTime)}">
            <span class="row-index-main">${escapeHtml(startTime)}</span>
            <span class="row-index-sub">${escapeHtml(endTime)}</span>
          </div>
        <div class="${rowClass}"${rowStyle}>
          ${isActive ? '<span class="lesson-live-aura" aria-hidden="true"></span>' : ''}
          <div class="row-body">
            <div class="row-top">
              <span class="row-title" title="${escapeHtml(item.sub)}">${lessonTitleHtml(item)}</span>
            </div>
            <div class="lesson-kind-row">
              ${lessonTypeHtml(item)}
              ${isActive ? '<span class="live-tag"><span class="live-dot pulse-live-tag"></span>сейчас</span>' : ''}
            </div>
            <div class="row-meta">${escapeHtml(item.teacher || '')}</div>
            <div class="row-meta row-meta-room">${escapeHtml(formatRoomLabel(item))}</div>
            ${progressBarHtml}
          </div>
        </div>
        </div>
      `;
    });
    const html = `<div class="list-card">${rowsHtml}</div>`;
    swapContent(container, html, animate);
  }

  function renderUmkdSubjects(animate = true) {
    selectedUmkdSubject = null;
    document.querySelector("#sectionUmkd > .profile-back").style.display = "inline-flex";
    const container = document.getElementById('umkdContainer');

    if (!liveUmkdData || !Array.isArray(liveUmkdData.records) || liveUmkdData.records.length === 0) {
      const failed = umkdLoadFailed;
      const loaded = Array.isArray(liveUmkdData?.records);
      if (!failed && !loaded) {
        swapContent(container, '<span class="masthead-eyebrow" style="margin-bottom:10px;display:block;">УМКД</span>' + loadingHtml('Учебные материалы загружаются'), animate);
        return;
      }
      swapContent(container, `
        <span class="masthead-eyebrow" style="margin-bottom:10px; display:block;">УМКД</span>
        <div class="notice-panel">
          <div class="notice-title">${failed ? 'Не удалось загрузить УМКД' : 'Дисциплин пока нет'}</div>
          <div class="notice-hint">${failed ? 'Проверьте интернет. Загрузка повторится автоматически.' : 'Учебные материалы этого семестра ещё не опубликованы.'}</div>
        </div>
      `, animate);
      return;
    }

    let itemsHtml = '';
    liveUmkdData.records.forEach((rec, index) => {
      itemsHtml += `
        <button type="button" class="umkd-subject-row row-enter" style="animation-delay:${Math.min(index, 8) * 0.04}s;" data-action="selectUmkdSubject(${index})">
          <span>${escapeHtml(rec.subjectName)}</span>
          <svg aria-hidden="true" class="ui-icon action-icon umkd-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg>
        </button>
      `;
    });

    swapContent(container, `
      <span class="masthead-eyebrow" style="margin-bottom:10px; display:block;">УМКД</span>
      <div class="list-card">${itemsHtml}</div>
    `, animate);
  }

  // Стандартные типы документов УМКД в Platonus — те же 4 категории и те
  // же fileTypeID видны для любой дисциплины (проверено напрямую через
  // /rest/student/umkd/<id>/ru), поэтому просто фиксируем их здесь.
  const UMKD_FILE_TYPES = [
    { id: 131, label: 'Силлабус (рабочая учебная программа)' },
    { id: 133, label: 'Конспект лекций' },
    { id: 134, label: 'Планы семинарских/лабораторных занятий' },
    { id: 138, label: 'Материалы текущего/рубежного/итогового контроля' },
  ];

  let currentUmkdSubjectName = ''; // для имени файла при «Поделиться»

  function selectUmkdSubject(index) {
    haptic('light');
    const container = document.getElementById('umkdContainer');
    const rec = liveUmkdData && liveUmkdData.records ? liveUmkdData.records[index] : null;

    if (!rec) {
      renderUmkdSubjects();
      return;
    }

    document.querySelector("#sectionUmkd > .profile-back").style.display = 'none';
    selectedUmkdSubject = rec.umkdID || rec.subjectName;
    currentUmkdSubjectName = rec.subjectName || '';

    let bodyHtml;
    const documentID = Number(rec.umkdID);
    if (Number.isSafeInteger(documentID) && documentID > 0) {
      bodyHtml = UMKD_FILE_TYPES.map(type => `
        <button type="button" class="umkd-item" data-action="openUmkdFile(${type.id}, ${documentID})">
          <span>${type.label}</span>
          <span class="umkd-document-action"><span>PDF</span><svg aria-hidden="true" class="ui-icon action-icon umkd-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m9 6 6 6-6 6"/></svg></span>
        </button>
      `).join('');
    } else {
      bodyHtml = '<div class="empty-state compact">файл ещё не сформирован в Platonus</div>';
    }

    swapContent(container, `
      <button type="button" class="profile-back navigation-back" data-action="renderUmkdSubjects()"><svg aria-hidden="true" class="ui-icon action-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m14 6-6 6 6 6"/></svg><span>Назад</span></button>
      <span class="masthead-eyebrow" style="margin-bottom:10px; display:block;">УМКД</span>
      <div class="notice-title" style="margin-bottom:6px;">${escapeHtml(rec.subjectName)}</div>
      <div class="row-meta" style="margin-bottom:12px;">${escapeHtml(rec.tutorName || '')}</div>
      <div class="list-card">${bodyHtml}</div>
    `, true);
  }

  // Раньше файл открывался через <iframe src="..."> — но встроенный
  // PDF-плагин внутри Telegram WebView часто показывает только первую
  // страницу и не даёт нормально листать/зумить. Вместо этого сами грузим
  // PDF.js (только когда реально открыли документ) и рисуем каждую
  // страницу отдельной картинкой в обычный прокручиваемый список —
  // Масштабирование страницы доступно и при просмотре документа.
  let pdfJsLoadPromise = null;
  function ensurePdfJsLoaded() {
    const ready = () => !!window.pdfjsLib?.GlobalWorkerOptions && typeof window.pdfjsLib.getDocument === 'function';
    if (ready()) return Promise.resolve();
    if (pdfJsLoadPromise) return pdfJsLoadPromise;
    pdfJsLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      const timer = setTimeout(() => fail(), 12000);
      const cleanup = () => {
        clearTimeout(timer);
        script.onload = null;
        script.onerror = null;
      };
      const fail = () => {
        cleanup();
        script.remove();
        reject(new Error('pdfjs_load_failed'));
      };
      script.onload = () => {
        if (!ready()) { fail(); return; }
        cleanup();
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        resolve();
      };
      script.onerror = fail;
      document.head.appendChild(script);
    });
    pdfJsLoadPromise = pdfJsLoadPromise.catch(error => {
      pdfJsLoadPromise = null;
      throw error;
    });
    return pdfJsLoadPromise;
  }

  // ==================================================================
  // ============ «ПОДЕЛИТЬСЯ» / СОХРАНИТЬ PDF ============
  // ==================================================================
  // Телефон: системное окно «Поделиться» (navigator.share с файлом).
  // Компьютер: диалог «Куда сохранить?» (showSaveFilePicker), а если
  // браузер его не умеет — обычное скачивание.
  let currentUmkdPdf = null; // { buffer, fileName } — последний открытый PDF
  let umkdViewer = null;
  function cancelUmkdViewer() {
    const viewer = umkdViewer;
    if (!viewer) return;
    umkdViewer = null;
    clearTimeout(viewer.timer);
    viewer.controller.abort();
    viewer.task?.destroy().catch(() => {});
  }

  const SHARE_ICON = '<svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3"/><path d="M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';
  const DOWNLOAD_ICON = '<svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M8 11l4 4 4-4"/><path d="M5 21h14"/></svg>';

  function isMobilePlatform() {
    const p = tg && tg.initData && tg.platform;
    if (p && p !== 'unknown') return ['ios', 'android', 'android_x'].includes(p);
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function buildUmkdFileName(fileTypeID) {
    const type = UMKD_FILE_TYPES.find(t => t.id === fileTypeID);
    const raw = [currentUmkdSubjectName, type ? type.label : 'УМКД'].filter(Boolean).join(' - ');
    const clean = raw.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    return (clean || 'umkd') + '.pdf';
  }

  function downloadBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function shareUmkdFile() {
    haptic('light');
    if (!currentUmkdPdf) return;
    const { buffer, fileName } = currentUmkdPdf;
    const blob = new Blob([buffer], { type: 'application/pdf' });

    // Preserve the working iPhone share sheet, also available in Android browsers.
    if (isMobilePlatform() && navigator.share && navigator.canShare) {
      try {
        const file = new File([blob], fileName, { type: 'application/pdf' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: fileName });
          return;
        }
      } catch (error) {
        if (error?.name === 'AbortError') return;
      }
    }

    // Start directly from the click: a blocked save picker must not consume activation.
    downloadBlob(blob, fileName);
  }

  async function openUmkdFile(fileTypeID, umkdid) {
    haptic('light');
    if (!platonusSession) return;
    const generation = authGeneration;
    cancelUmkdViewer();
    const viewer = {controller: new AbortController()};
    umkdViewer = viewer;
    const isCurrent = () => viewer === umkdViewer && generation === authGeneration;

    const overlay = document.getElementById('umkdFileOverlay');
    const frame = document.getElementById('umkdFileFrame');
    const shareBtn = document.getElementById('umkdShareBtn');
    frame.innerHTML = loadingHtml('Документ загружается');
    overlay.classList.add('active');
    lockBodyScroll();

    currentUmkdPdf = null;
    shareBtn.style.display = 'none';
    shareBtn.innerHTML = isMobilePlatform() ? SHARE_ICON : DOWNLOAD_ICON;

    try {
      viewer.timer = setTimeout(() => viewer.controller.abort(), 30000);
      const file = fetch(
        `${API_BASE}/api/umkd-file?fileTypeID=${encodeURIComponent(fileTypeID)}&umkdid=${encodeURIComponent(umkdid)}`,
        { credentials: 'same-origin', signal: viewer.controller.signal }
      ).then(resp => {
        if (!resp.ok) throw new Error('bad_status_' + resp.status);
        return resp.arrayBuffer();
      });
      const [arrayBuffer] = await Promise.all([file, ensurePdfJsLoaded()]);
      clearTimeout(viewer.timer);
      if (!isCurrent()) return;

      // pdf.js забирает буфер себе, поэтому для «Поделиться» храним копию
      currentUmkdPdf = { buffer: arrayBuffer.slice(0), fileName: buildUmkdFileName(fileTypeID) };
      shareBtn.style.display = 'flex';

      viewer.task = window.pdfjsLib.getDocument({ data: arrayBuffer, isEvalSupported: false });
      const pdf = await viewer.task.promise;
      if (!isCurrent()) return;
      frame.innerHTML = '';
      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
        const page = await pdf.getPage(pageNum);
        if (!isCurrent()) return;
        const viewport = page.getViewport({ scale: 1.6 });
        const canvas = document.createElement('canvas');
        canvas.className = 'umkd-pdf-page';
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        frame.appendChild(canvas);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        if (!isCurrent()) return;
        page.cleanup();
      }
    } catch (err) {
      if (!isCurrent()) return;
      frame.innerHTML = '<div class="umkd-file-status">Не удалось загрузить документ. Попробуйте ещё раз.</div>';
    } finally {
      // Rendered canvases and the download buffer no longer need the worker.
      if (umkdViewer === viewer) cancelUmkdViewer();
    }
  }

  function closeUmkdFile() {
    haptic('light');
    const overlay = document.getElementById('umkdFileOverlay');
    const frame = document.getElementById('umkdFileFrame');
    overlay.classList.remove('active');
    frame.innerHTML = '';
    currentUmkdPdf = null;
    cancelUmkdViewer();
    document.getElementById('umkdShareBtn').style.display = 'none';
    unlockBodyScroll();
  }

  let EXAMS_SCHEDULE = null;
  let examsLoadFailed = false, examsUpdatedAt = 0, examsRetryAt = 0, examsRequest = null;
  function fetchExams(force = false) {
    if (navigator.onLine === false || offlineStudyMode) return Promise.resolve(EXAMS_SCHEDULE);
    const generation = authGeneration;
    if (examsRequest?.generation === generation) return examsRequest.work;
    if (!force && (Date.now() < examsRetryAt || (examsUpdatedAt && Date.now() - examsUpdatedAt < 60000))) return Promise.resolve(EXAMS_SCHEDULE);
    const work = platonusFetch('/api/exams').then(data => {
      if (!data || !Array.isArray(data.exams)) throw new Error('invalid_exams');
      if (generation !== authGeneration) return null;
      EXAMS_SCHEDULE = data.exams;
      examsLoadFailed = false;
      examsRetryAt = 0;
      examsUpdatedAt = Date.now();
      saveCachedStudentData();
      if (currentSection === 'exams') renderExams(false);
      return data.exams;
    }).catch(() => {
      if (generation === authGeneration) {
        examsLoadFailed = true;
        examsRetryAt = Date.now() + 60000;
        if (currentSection === 'exams') renderExams(false);
      }
      return null;
    });
    const pending = {generation, work};
    examsRequest = pending;
    work.finally(() => { if (examsRequest === pending) examsRequest = null; });
    return work;
  }
  function examSortKey(exam) {
    const date = String(exam.date || '');
    const local = /^(\d{2})[./-](\d{2})[./-](\d{4})$/.exec(date);
    return `${local ? `${local[3]}-${local[2]}-${local[1]}` : date || '9999-99-99'} ${exam.time || '99:99'}`;
  }
  function renderExams(animate = true) {
    const container = document.getElementById('examsContainer');
    const heading = '<span class="masthead-eyebrow" style="margin-bottom:10px;display:block;">Экзамены</span>';
    if (offlineStudyMode && !EXAMS_SCHEDULE) {
      swapContent(container, heading + '<div class="notice-panel">Экзамены ещё не сохранены. Открой приложение при подключении к интернету.</div>', animate);
      return;
    }
    const warning = examsLoadFailed ? '<div class="notice-panel" role="status"><div class="notice-hint">Не удалось обновить расписание экзаменов. Загрузка повторится автоматически.</div></div>' : '';
    if (!EXAMS_SCHEDULE?.length) {
      if (!EXAMS_SCHEDULE && !examsLoadFailed) { swapContent(container, heading + loadingHtml('Расписание экзаменов загружается'), animate); return; }
      swapContent(container, heading + (examsLoadFailed ? warning : `<div class="notice-panel" role="status">
        <div class="notice-title">Расписание экзаменов пока пусто</div>
        <div class="notice-hint">Как только даты будут опубликованы, они появятся здесь.</div></div>`), animate);
      return;
    }
    const sorted = [...EXAMS_SCHEDULE].sort((a, b) => examSortKey(a).localeCompare(examSortKey(b)));
    const cards = sorted.map(exam => `<article class="notice-panel exam-card">
      <div class="exam-when">${escapeHtml(exam.date || 'Дата уточняется')} · ${escapeHtml(exam.time || 'Время уточняется')}</div>
      <h2 class="exam-title">${escapeHtml(exam.subject)}</h2>
      <div class="row-meta">${escapeHtml(exam.room ? `Аудитория: ${exam.room}` : 'Аудитория уточняется')}</div>
    </article>`).join('');
    swapContent(container, heading + warning + cards, animate);
  }

  let restoringLogin = false;
  async function activateOfflineStudy(saved) {
    if (navigator.onLine !== false || saved?.platonus_remember !== '1'
      || lsSafe(() => localStorage.getItem(localCacheKey('signed_out')), null) === '1') return false;
    let student;
    try { student = JSON.parse(saved.platonus_student || 'null'); } catch {return false;}
    if (!Number.isSafeInteger(Number(student?.studentID)) || Number(student.studentID) <= 0) return false;
    window.unilinkStudy?.bind(student, localCacheKey('academic'));
    const savedStudy = window.unilinkStudy?.read();
    if (!savedStudy) return false;
    const generation = authGeneration;
    platonusStudent = student;
    const cache = await loadCachedStudentData();
    if (generation !== authGeneration) return false;
    if (Number(cache?.meta?.student?.studentID) === Number(student.studentID)) applyCachedStudentData(cache);
    if (savedStudy.scheduleEntry) applyWeekCacheEntry(savedStudy.scheduleEntry);
    trueCurrentWeekInfo = null; // A saved week is never labelled as the live current week.
    EXAMS_SCHEDULE = Array.isArray(savedStudy.exams) ? savedStudy.exams : null;
    examsUpdatedAt = savedStudy.examsAt || 0;
    offlineStudyMode = true;
    window.unilinkStudy?.offline(true);
    showLoginOverlay(false);
    detectToday(true); updateWeekStepperUI(); renderCurrentSection();
    return true;
  }
  async function restoreSavedLogin() {
    if (restoringLogin) return;
    restoringLogin = true;
    const generation = authGeneration;
    setLoginRestoreState('checking');
    let saved, restored;
    try {
      saved = await csGetMany(['platonus_student', 'platonus_remember']);
      if (generation !== authGeneration) return;
      if (await activateOfflineStudy(saved)) {setLoginRestoreState(''); return;}
      restored = await silentRelogin();
      // Give the browser a brief chance to restore its cookie store on a cold launch.
      // The saved preference is only a retry hint, never proof of authentication.
      if (!restored && saved.platonus_remember === '1' && saved.platonus_student) {
        for (const delay of [300, 900]) {
          await new Promise(resolve => setTimeout(resolve, delay));
          if (generation !== authGeneration) return;
          restored = await silentRelogin();
          if (restored) break;
        }
      }
    } catch {
      // Connection may disappear while the initial session check is pending.
      if (generation === authGeneration && await activateOfflineStudy(saved)) {setLoginRestoreState(''); return;}
      if (generation === authGeneration) setLoginRestoreState('retry');
      return;
    } finally {
      restoringLogin = false;
    }
    if (generation !== authGeneration) return;
    setLoginRestoreState('');
    persistLogin = saved.platonus_remember !== '0';
    document.getElementById('rememberLoginInput').checked = persistLogin;
    try { platonusStudent = JSON.parse(saved.platonus_student || 'null'); }
    catch (e) { platonusStudent = null; }

    if (restored) {
      offlineStudyMode = false;
      window.unilinkStudy?.bind(platonusStudent, localCacheKey('academic'));
      window.unilinkStudy?.offline(false);
      const savedStudy = window.unilinkStudy?.read();
      if (Array.isArray(savedStudy?.exams)) {EXAMS_SCHEDULE = savedStudy.exams; examsUpdatedAt = savedStudy.examsAt || 0;}
      // Сразу показываем то, что есть в кэше — без ожидания сети.
      const cachedData = await loadCachedStudentData();
      if (generation !== authGeneration) return;
      if (cachedData) {
        applyCachedStudentData(cachedData);
        detectToday(true);
        updateStatusBarAndLive();
        selectDay(selectedDay, null, true);
        if (currentSection === 'profile') {
          renderProfile(false);
        } else if (currentSection === 'grades') {
          renderGrades(false);
        } else if (currentSection === 'umkd') {
          renderUmkdSubjects(false);
        } else {
          renderSchedule(false);
        }
      }

      showLoginOverlay(false);
      document.getElementById('loginOverlay').style.display = 'none';

      // Свежие данные всё равно грузим в фоне и тихо обновляем экран,
      // когда придёт ответ (см. конец loadLiveStudentData).
      loadLiveStudentData();
      window.univerChat?.onLogin?.();
    } else {
      showLoginOverlay(true);
    }
  }

  document.addEventListener('DOMContentLoaded', async () => {
    initScheduleFilter();
    authStorageWork = Promise.all(['platonus_session', 'platonus_login', 'platonus_password'].map(csRemove));

    const savedAccent = lsSafe(() => localStorage.getItem('user_accent'), null) || 'default';
    applyAccentTheme(savedAccent, false);
    detectToday(true);
    updateStatusBarAndLive();
    updateWeekStepperUI();
    selectDay(selectedDay, null, true);
    initIndicatorsNoAnim();
    initTabIndicatorNoAnim();

    if (document.fonts && document.fonts.ready) {
      const alignIndicators = () => {
        updateDayIndicator();
        updateTabIndicator();
      };
      document.fonts.ready.then(alignIndicators);
      document.fonts.addEventListener('loadingdone', alignIndicators);
    }

    let lastLiveDate = timetableNow().date;
    const refreshLiveUI = () => {
      if (document.hidden || !platonusSession) return;
      const now = timetableNow();
      const newDay = lastLiveDate !== now.date;
      if (newDay) {
        detectToday(selectedDay === realTodayName && !userNavigatedWeek);
        lastLiveDate = now.date;
      }
      const liveDay = schedulePhase()?.kind !== 'break' && selectedDay === now.day && browsedWeekInfo && dayHasClasses(selectedDay);
      const repaint = currentSection === 'schedule' && (newDay || liveDay);
      if (repaint) renderSchedule(false);
      updateStatusBarAndLive();
    };
    setInterval(refreshLiveUI, 15000);
    setInterval(refreshVisibleAcademicData, 15000);
    document.addEventListener('visibilitychange', refreshVisibleAcademicData);
    document.addEventListener('visibilitychange', refreshLiveUI);
    window.dispatchEvent(new Event('univer-ready'));
    // Visible-only polling; browsers suspend this while the PWA is closed.
    let studyCheckBusy = false;
    let lastBreakRefresh = 0;
    let breakGeneration = null;
    const checkStudyChanges = async () => {
      if (studyCheckBusy || document.hidden || !platonusSession || offlineStudyMode || navigator.onLine === false || liveLoadInFlight) return;
      const info = trueCurrentWeekInfo || browsedWeekInfo;
      if (currentSection === 'grades') return;
      studyCheckBusy = true;
      try {
        const phase = schedulePhase();
        if (phase?.kind === 'break' && breakGeneration === authGeneration && Date.now() - lastBreakRefresh < 300000) {
          // Between terms only the grade journal needs minute polling.
          if (platonusStudent) await refreshGrades();
        } else if (!info || (phase && (phase.kind === 'break' || phase.term !== info.term || phase.studyYear !== info.studyYear || phase.week !== info.week))) {
          breakGeneration = authGeneration;
          lastBreakRefresh = phase?.kind === 'break' ? Date.now() : 0;
          await loadLiveStudentData();
        } else {
          const viewed = browsedWeekInfo || info;
          await Promise.allSettled([fetchJournal(info.studyYear, info.term), refreshWeekInBackground(viewed.studyYear, viewed.term, viewed.week)]);
        }
      }
      finally { studyCheckBusy = false; }
    };
    setInterval(checkStudyChanges, 60000);
    document.addEventListener('visibilitychange', checkStudyChanges);

    await restoreSavedLogin();

  });
  window.addEventListener('offline', () => {
    if (!platonusStudent || (!platonusSession && !offlineStudyMode)) return;
    offlineStudyMode = true;
    window.unilinkStudy?.bind(platonusStudent, localCacheKey('academic'));
    window.unilinkStudy?.offline(true);
  });
  window.addEventListener('online', () => {
    if (!offlineStudyMode) return;
    if (platonusSession) {
      offlineStudyMode = false; window.unilinkStudy?.offline(false); loadLiveStudentData();
    } else restoreSavedLogin();
  });

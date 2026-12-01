(() => {
  'use strict';
  const cache = new Map(), opened = new Set();
  const views = new WeakMap();
  let epoch = 0;
  const escape = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const paint = (body, html) => { if (window.unilinkMotion) window.unilinkMotion.replace(body, html); else body.innerHTML = html; };
  function groupLabel(name, index) {
    if (/(?:-Lab$|лаборатор)/i.test(name)) return 'Лабораторные';
    if (/(?:-SRSP$|срсп)/i.test(name)) return 'СРСП';
    if (/(?:-L$|лекци)/i.test(name)) return 'Лекции';
    if (/(?:-P$|практи)/i.test(name)) return 'Практика';
    return name || `Группа ${index+1}`;
  }
  function groupsHtml(groups) {
    if (!Array.isArray(groups)) throw new Error('invalid_details');
    if (!groups.length) return '<p class="grade-points-empty">Оценок за контрольные точки пока нет</p>';
    groups.forEach(group => {
      if (!group || !Array.isArray(group.marks)) throw new Error('invalid_group');
      group.marks.forEach(point => {
        if (!point || typeof point.date !== 'string') throw new Error('invalid_point');
        const stamp = Date.parse(point.date + 'T00:00:00Z');
        const absent = point.mark === null && point.status === 'absent';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(point.date) || !Number.isFinite(stamp)
          || new Date(stamp).toISOString().slice(0,10) !== point.date || !absent && (typeof point.mark !== 'number'
          || !Number.isFinite(point.mark) || point.mark < 0 || point.mark > 100)) throw new Error('invalid_point');
      });
    });
    if (groups.every(group => group.marks.length === 0)) return '<p class="grade-points-empty">Оценок за контрольные точки пока нет</p>';
    return groups.map((group,index) => {
    const points = group.marks.slice().sort((a,b) => a.date.localeCompare(b.date));
    const months = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
    const multipleYears = new Set(points.map(point => point.date.slice(0,4))).size > 1;
    const monthGroups = [];
    for (const point of points) {
      const key = point.date.slice(0,7), previous = monthGroups.at(-1);
      if (previous?.key === key) previous.count++;
      else monthGroups.push({key, count:1});
    }
    const monthHeaders = monthGroups.map(month => {
      const [year,number] = month.key.split('-');
      const label = months[Number(number)-1];
      return `<th scope="colgroup" colspan="${month.count}">${label}${multipleYears ? ` ${year}` : ''}</th>`;
    }).join('');
    const dates = points.map(point=>{
      const [year,month,day]=point.date.split('-');
      return `<th scope="col"><time datetime="${point.date}" aria-label="${day}.${month}.${year}" title="${day}.${month}.${year}">${Number(day)}</time></th>`;
    }).join('');
    const marks = points.map(point => point.status === 'absent' && point.mark === null
      ? '<td><span class="grade-point-mark grade-point-absence" aria-label="Отсутствие на занятии">н</span></td>'
      : `<td><span class="grade-point-mark">${escape(point.mark.toLocaleString('ru-RU',{maximumFractionDigits:2}))}</span></td>`).join('');
    const table = points.length ? `<div class="grade-points-scroll" tabindex="0" role="region" aria-label="${escape(group.name || groupLabel(group.name,index))}: месяцы, даты и оценки; прокрутка вбок"><table class="grade-points-table" style="--grade-column-count:${points.length}" aria-label="Месяцы, даты и оценки"><colgroup><col class="grade-label-column"><col span="${points.length}"></colgroup><thead><tr class="grade-month-row"><th scope="row">Месяц</th>${monthHeaders}</tr><tr class="grade-date-row"><th scope="row">Дата</th>${dates}</tr></thead><tbody><tr><th scope="row">Оценка</th>${marks}</tr></tbody></table></div>` : '<p class="grade-points-empty">Оценок за контрольные точки пока нет</p>';
    return `<section class="grade-points-group" aria-label="${escape(groupLabel(group.name,index))}"><h3>${escape(group.name || groupLabel(group.name,index))}${group.tutor ? ` <span class="grade-points-tutor">(${escape(group.tutor)})</span>` : ''}</h3>${table}</section>`;
    }).join('');
  }
  const dateLabel = value => value.split('-').reverse().join('.');
  const rangeLabel = period => `${dateLabel(period.start)} — ${dateLabel(period.end)}`;
  const inside = (point, period) => point.date >= period.start && point.date <= period.end;
  const filterGroups = (groups, predicate) => groups.map(group => ({ ...group, marks: group.marks.filter(predicate) }));
  const journalDate = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Almaty', year:'numeric', month:'2-digit', day:'2-digit'});
  function unconfirmedRk2Marks(entry) {
    if (!entry.periods || !Array.isArray(entry.metrics)) return [];
    const metrics = entry.metrics.filter(metric => typeof metric?.name === 'string')
      .map(metric => [metric.name.toLowerCase().replace(/[\s.]/g, ''), metric.mark]);
    const values = (pattern, period) => metrics
      .filter(([name]) => pattern.test(name) && name.endsWith(period))
      .map(([,mark]) => mark);
    const checkpoint = /^рк/;
    const average = /^ср(?:тек|едн[а-яё]*тек)/;
    const asNumber = value => typeof value === 'number' || typeof value === 'string' && /^\d+(?:[.,]\d+)?$/.test(value.trim())
      ? Number(String(value).replace(',', '.')) : NaN;
    const isBlank = value => value == null || typeof value === 'string' && /^\s*[-–—]?\s*$/.test(value);
    const rk2 = values(checkpoint, '2');
    const average2 = values(average, '2');
    if ((!rk2.length && !average2.length) || !rk2.every(isBlank)) return [];

    const round = value => Math.round(value * 100) / 100;
    const today = journalDate.format(new Date());
    const previous = new Set([...values(checkpoint, '1'), ...values(average, '1')].map(value => round(asNumber(value))));
    const marks = entry.groups.flatMap(group => group.marks)
      .filter(point => typeof point.mark === 'number' && inside(point, entry.periods[1]));
    const copies = marks.filter(point => point.date === today && point.mark > 0 && previous.has(round(point.mark)));
    if (!copies.length) return [];
    if (average2.every(value => isBlank(value) || asNumber(value) === 0)) {
      return copies.length === marks.length ? copies : [];
    }

    // If RK2 already has grades, only withhold a single identifiable copy
    // whose removal reconciles the table with the journal's reported average.
    if (copies.length !== 1 || marks.length < 2) return [];
    const averages = average2.filter(value => !isBlank(value)).map(value => round(asNumber(value)));
    const expected = averages[0];
    if (!(expected > 0 && expected <= 100) || !averages.every(value => value === expected)) return [];
    const total = marks.reduce((sum, point) => sum + point.mark, 0);
    const withCopy = round(total / marks.length);
    const withoutCopy = round((total - copies[0].mark) / (marks.length - 1));
    return withoutCopy === expected && withCopy !== expected ? copies : [];
  }
  function periodsHtml(entry) {
    const unconfirmed = new Set(unconfirmedRk2Marks(entry));
    if (unconfirmed.size) entry = {...entry, groups:filterGroups(entry.groups, point => !unconfirmed.has(point))};
    const ready = !!entry.periods, selected = ready ? entry.selected : 'all';
    const absenceNote = entry.groups.some(group => group.marks.some(point => point.mark === null && point.status === 'absent'))
      ? '<p class="grade-period-note">«н» — отсутствие на занятии. Эта отметка не входит в число оценок.</p>' : '';
    const count = predicate => entry.groups.reduce((total, group) => total + group.marks.filter(point => typeof point.mark === 'number' && predicate(point)).length, 0);
    const tabs = `<div class="grade-period-tabs" role="group" aria-label="Контрольные точки">${[['rk1','РК 1'],['rk2','РК 2'],['all','Все']].map(([id,label]) => {
      const period = entry.periods?.find(item => item.id === id);
      const amount = ready ? count(point => id === 'all' || inside(point, period)) : null;
      return `<button type="button" data-grade-period="${id}" aria-pressed="${selected === id}" ${['rk1','rk2'].includes(id) && !ready ? 'disabled' : ''}>${label}${amount == null ? '' : `<span>${amount}</span>`}</button>`;
    }).join('')}</div>`;
    if (!ready) return tabs + absenceNote + `<p class="grade-period-note" role="status">${entry.calendarPending ? 'Определяем периоды по академическому календарю. Пока показаны все оценки.' : 'Не удалось определить границы РК для этого семестра. Показаны все оценки.'}</p>`
      + (!entry.calendarPending && entry.retryCalendar ? '<button type="button" class="grade-calendar-retry">Повторить загрузку календаря</button>' : '') + groupsHtml(entry.groups);
    const outside = point => !entry.periods.some(period => inside(point, period));
    const extra = entry.groups.reduce((total,group) => total + group.marks.filter(outside).length, 0);
    const section = period => `<section class="grade-period-section"><h3 class="grade-period-title">Оценки за период ${period.id === 'rk1' ? 'РК 1' : 'РК 2'}</h3><p class="grade-period-note">${rangeLabel(period)}</p>${groupsHtml(filterGroups(entry.groups, point => inside(point, period)))}</section>`;
    if (selected === 'all') return tabs + absenceNote + groupsHtml(entry.groups);
    const content = section(entry.periods.find(period => period.id === selected)) + (extra ? `<p class="grade-period-note">Ещё ${extra} записей вне границ периодов — в разделе «Все».</p>` : '');
    return tabs + absenceNote + '<p class="grade-period-note">Разделено по датам академического календаря.</p>' + content;
  }
  function paintGroups(body, entry, feedback = '') {
    paint(body, periodsHtml(entry) + feedback);
    body.querySelectorAll?.('[data-grade-period]').forEach(button => button.addEventListener('click', () => {
      entry.selected = button.dataset.gradePeriod;
      entry.userSelected = true;
      paintGroups(body, entry);
      body.querySelector(`[data-grade-period="${entry.selected}"]`)?.focus();
    }));
    body.querySelector('.grade-calendar-retry')?.addEventListener('click', entry.retryCalendar);
  }
  function failureHint(error) {
    const message = String(error?.message || '');
    if (message === 'offline') return 'Нет подключения к интернету.';
    if (/GD_TIMEOUT|TimeoutError|AbortError/.test(message) || ['TimeoutError','AbortError'].includes(error?.name)) return 'Platonus отвечает слишком долго (GD_TIMEOUT).';
    const diagnostic = message.match(/\bGD_FORMAT(?:_[A-Z0-9]+)*\b/)?.[0];
    if (diagnostic) return `Platonus вернул неподдерживаемый формат оценок (${diagnostic}). Передай этот код для проверки.`;
    if (['invalid_details','invalid_group','invalid_point'].includes(message)) return 'Приложение не смогло прочитать данные (GD_FORMAT_UI). Обнови приложение через профиль.';
    if (/GD_PROFILE/.test(message)) return 'Не удалось проверить учебный профиль (GD_PROFILE).';
    if (/GD_UPSTREAM/.test(message)) return 'Platonus временно не отдаёт данные предмета (GD_UPSTREAM).';
    if (/platonus_auth_unavailable/.test(message)) return 'Platonus не подтвердил доступ к предмету. Попробуй обновить список оценок.';
    return '';
  }
  async function load(details, context) {
    const body = details.querySelector('.grade-details-body');
    const subject = context.subjects[Number(details.dataset.gradeIndex)];
    const subjectID = Number(subject?.subjectID);
    const queryID = Number(subject?.queryID);
    const querySuffix = Number.isSafeInteger(queryID) && queryID > 0 ? `&queryID=${queryID}` : '';
    if (!Number.isSafeInteger(subjectID) || subjectID < 1 || !context.year || context.term == null) {
      paint(body, '<p class="grade-points-empty">Подробные оценки пока недоступны. Обнови список дисциплин.</p>');
      return;
    }
    const key = `${context.generation}:${context.studentID}:${context.year}:${context.term}:${subjectID}${querySuffix}`;
    if (!details.open) { opened.delete(key); return; }
    opened.add(key);
    const revision = epoch;
    views.set(body, key);
    const visible = () => revision === epoch && body.isConnected && details.open && views.get(body) === key;
    let entry = cache.get(key);
    if (!entry) { entry = {}; cache.set(key, entry); }
    entry.metrics = subject.exams;
    function loadCalendar(force = false) {
      if (entry.calendarPending || typeof context.calendar !== 'function') return;
      entry.calendarPending = true;
      if (entry.groups && visible()) paintGroups(body, entry);
      entry.calendarWork = Promise.resolve().then(() => context.calendar(force)).then(data => {
        if (revision !== epoch) return;
        const matches = Number(data?.studentID) === Number(context.studentID)
          ? data.gradingPeriods?.filter(item => Number(item.studyYear) === Number(context.year) && Number(item.term) === Number(context.term)) : [];
        const periods = matches?.length === 1 ? matches[0].periods : null;
        const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
          && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0,10) === value;
        if (!Array.isArray(periods) || periods.length !== 2 || periods.some((period,index) =>
          period.id !== (index ? 'rk2' : 'rk1') || !validDate(period.start) || !validDate(period.end) || period.start > period.end)
          || periods[0].end >= periods[1].start) throw new Error('calendar_periods_unavailable');
        entry.periods = periods;
        if (!entry.userSelected) {
          const now = new Date(), today = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
          entry.selected = today >= periods[1].start ? 'rk2' : 'rk1';
        }
      }).catch(() => { /* Grades remain available when the calendar cannot be resolved. */ })
        .finally(() => { entry.calendarPending = false; });
      entry.calendarWork.then(() => { if (entry.groups && visible()) paintGroups(body, entry); });
    }
    entry.retryCalendar = typeof context.calendar === 'function' ? () => loadCalendar(true) : null;
    if (!entry.calendarWork) loadCalendar();
    // A rerender can replace the body while the shared calendar request is pending.
    else if (entry.calendarPending) entry.calendarWork.then(() => { if (entry.groups && visible()) paintGroups(body, entry); });
    if (entry.groups) paintGroups(body,entry);
    else paint(body, window.unilinkLoading.html('Контрольные точки загружаются'));
    if (!entry.work && (!entry.at || Date.now() - entry.at >= 60000)) {
      entry.work = context.fetch(`/api/grade-details?year=${context.year}&term=${context.term}&subjectID=${subjectID}${querySuffix}`)
        .then(data => {
          const html = groupsHtml(data?.groups);
          if (revision !== epoch) return;
          entry.html = html; entry.at = Date.now();
          entry.groups = data.groups;
        }).finally(() => { entry.work = null; });
    }
    try {
      if (entry.work) await entry.work;
      if (visible()) paintGroups(body,entry);
    } catch (error) {
      if (!visible()) return;
      const feedback = `<div class="grade-points-error" role="status"><p>Не удалось загрузить контрольные точки. ${failureHint(error)}</p><button type="button" class="grade-points-retry">Попробовать снова</button></div>`;
      if(entry.groups)paintGroups(body,entry,feedback);else paint(body,feedback);
      body.querySelector('.grade-points-retry').addEventListener('click', () => load(details, context));
    }
  }
  window.unilinkGradeDetails = {
    groupsHtml,
    attach(root, context) {
      const revision = epoch;
      if (root.gradeDetailsToggle) root.removeEventListener('toggle', root.gradeDetailsToggle, true);
      root.gradeDetailsToggle = event => {
        if (revision === epoch && event.target.matches?.('details[data-grade-index]')) load(event.target, context);
      };
      root.addEventListener('toggle', root.gradeDetailsToggle, true);
      root.querySelectorAll('details[data-grade-index]').forEach(details => {
        const subject = context.subjects[Number(details.dataset.gradeIndex)];
        const id = Number(subject?.subjectID), queryID = Number(subject?.queryID);
        const querySuffix = Number.isSafeInteger(queryID) && queryID > 0 ? `&queryID=${queryID}` : '';
        const key = `${context.generation}:${context.studentID}:${context.year}:${context.term}:${id}${querySuffix}`;
        if (opened.has(key)) { details.open = true; load(details, context); }
      });
    },
    reset() { epoch++; cache.clear(); opened.clear(); },
  };
})();

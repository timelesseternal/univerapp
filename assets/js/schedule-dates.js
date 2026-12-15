/* Week dates come from this student's academic calendar, never the device week. */
(() => {
  const requests = new Map();
  const starts = new Map();
  const maxWeeks = 15;
  let terms = [];
  let gradingPeriods = [];
  let available = {};
  const validYear = value => Number.isInteger(value) && value >= 1900 && value <= 2200;
  const validTerm = value => Number.isInteger(value) && value >= -2 && value <= 12;

  // The list of terms is year-specific. A term offered this year may not exist in an older year.
  function setPeriods(data) {
    if (!data) return;
    const result = {};
    const year = Number(data.selectedStudyYear);
    const options = Array.isArray(data.termList) ? data.termList : [];
    const years = Array.isArray(data.studyYearList) ? data.studyYearList : [];
    const disabled = (list, value) => list.some(item => Number(item?.value) === value && (item?.disabled || item?.noSelectionOption));
    function add(y, t) {
      if (!validYear(y) || !validTerm(t) || disabled(years,y) || (y === year && disabled(options,t))) return;
      const list = result[y] ??= [];
      if (!list.includes(t)) list.push(t);
    }
    for (const [key, list] of Object.entries(data.studyYearTermMap || {})) {
      if (!Array.isArray(list)) continue;
      for (const value of list) {
        if (typeof value === 'number' || (typeof value === 'string' && /^-?\d+$/.test(value))) add(Number(key), Number(value));
      }
    }
    if (!Object.keys(result).length) {
      for (const item of terms) add(item.studyYear, item.term);
    }
    if (!data.studyYearTermMap?.[year]) {
      for (const option of options) if (option?.value != null && option.value !== '') add(year, Number(option.value));
    }
    if (data.selectedTerm != null) add(year, Number(data.selectedTerm));
    if (Object.keys(result).length) available = result;
  }
  function periods() {
    if (Object.keys(available).length) return available;
    const result = {};
    for (const {studyYear, term} of terms) {
      if (validYear(studyYear) && validTerm(term)) (result[studyYear] ??= []).push(term);
    }
    return result;
  }
  function weekNumbers(list) {
    if (!Array.isArray(list)) return [];
    const weeks = list.filter(v => typeof v === 'number' || typeof v === 'string').map(Number)
      .filter(v => Number.isInteger(v) && v >= 1 && v <= maxWeeks);
    return [...new Set(weeks)].sort((a,b) => a-b);
  }
  const campusDate = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Almaty',year:'numeric',month:'2-digit',day:'2-digit'});
  function setTerms(periods) {
    if (!Array.isArray(periods)) return;
    gradingPeriods = periods;
    terms = periods.filter(item => Array.isArray(item?.periods)).map(({studyYear, term, periods}) => ({
      studyYear, term, start: periods?.[0]?.start, end: periods?.at(-1)?.end
    })).filter(item => dates(item.start, 1) && dates(item.end, 1) && item.start <= item.end);
  }
  function phase(entry, today = campusDate.format(new Date())) {
    const known = [...terms];
    if (entry?.weekInfo && dates(entry.semesterStart, 1) && dates(entry.semesterEnd, 1)) {
      const same = known.findIndex(t => t.studyYear === entry.weekInfo.studyYear && t.term === entry.weekInfo.term);
      const term = {...entry.weekInfo, start:entry.semesterStart, end:entry.semesterEnd};
      if (same < 0) known.push(term);
      else known[same] = term;
    }
    if (!known.length) return null;
    const active = known.filter(t => t.start <= today && today <= t.end);
    if (active.length > 1) return null;
    // Platonus may keep returning the final teaching week during the break.
    const period = active[0] || known.filter(t => t.end < today).sort((a,b) => b.end.localeCompare(a.end))[0];
    if (!period) return {kind:'break', today};
    const {studyYear, term, start, end} = period;
    const monday = dates(start, 1)[0].getTime();
    const weekOf = date => 1 + Math.floor((Date.parse(date) - monday) / 604800000);
    const lastWeek = Math.min(maxWeeks, weekOf(end));
    const week = weekOf(today);
    if (today > end || week > lastWeek) return {kind:'break', today, studyYear, term, lastWeek};
    return {kind:'lessons', studyYear, term, week, lastWeek, today};
  }
  let revision = 0;
  const buttons = ['ПН','ВТ','СР','ЧТ','ПТ','СБ','ВС'];
  const iso = date => date.toISOString().slice(0,10);
  const short = date => `${String(date.getUTCDate()).padStart(2,'0')}.${String(date.getUTCMonth()+1).padStart(2,'0')}`;
  function dates(start, week) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !Number.isInteger(Number(week)) || week < 1 || week > 60) return null;
    const monday = new Date(start+'T00:00:00Z');
    if (!Number.isFinite(monday.getTime()) || iso(monday) !== start) return null;
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay()+6)%7 + (Number(week)-1)*7);
    return Array.from({length:7},(_,index)=>new Date(monday.getTime()+index*86400000));
  }
  function paint(values) {
    buttons.forEach((name,index)=>{
      const button=document.getElementById('btn-'+name);if(!button)return;
      const label=document.createElement('span');label.className='day-name';label.textContent=name;
      const number=document.createElement('span');number.className='day-date';number.textContent=values?String(values[index].getUTCDate()):'—';
      button.replaceChildren(label,number);
      button.setAttribute('aria-label',values?`${name}, ${short(values[index])}.${values[index].getUTCFullYear()}`:name);
    });
    const label=document.getElementById('weekStepLabel');
    label?.querySelector('.week-date-range')?.remove();
    if(label&&values){const range=document.createElement('span');range.className='week-date-range';range.textContent=`${short(values[0])}–${short(values[6])}`;label.append(range);}
  }
  async function render({weekInfo,student,calendar,semesterStart}) {
    const run=++revision;paint(null);
    if(!weekInfo||!student?.studentID||typeof calendar!=='function')return;
    const key=`${student.studentID}:${weekInfo.studyYear}:${weekInfo.term}`;
    const direct = dates(semesterStart, weekInfo.week);
    if (direct) {
      starts.set(key,semesterStart);
      paint(direct);
      return;
    }
    if(!requests.has(key))requests.set(key,Promise.resolve().then(calendar).then(data=>{
      if(Number(data?.studentID)!==Number(student.studentID))return null;
      const periods=data.gradingPeriods?.filter(item=>Number(item.studyYear)===Number(weekInfo.studyYear)&&Number(item.term)===Number(weekInfo.term));
      return periods?.length===1?periods[0].periods?.[0]?.start:null;
    }));
    const request = requests.get(key);
    try{const start=await request;if(requests.get(key)!==request)return;if(!start){requests.delete(key);return;}starts.set(key,start);if(run===revision)paint(dates(start,weekInfo.week));}
    catch{requests.delete(key);}
  }
  function forStudent(student, weekInfo) {
    if (!student?.studentID || !weekInfo) return null;
    return dates(starts.get(`${student.studentID}:${weekInfo.studyYear}:${weekInfo.term}`), weekInfo.week);
  }
  function showCurrentDates(today) {
    revision++;
    paint(dates(today, 1));
  }
  window.unilinkScheduleDates={
    render,dates,showCurrentDates,maxWeeks,forStudent,setTerms,gradingPeriods:()=>gradingPeriods,phase,
    setPeriods,periods,weekNumbers,
    reset(){revision++;requests.clear();starts.clear();available={};setTerms([]);paint(null);}
  };
})();

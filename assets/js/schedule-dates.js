/* Week dates come from this student's academic calendar, never the device week. */
(() => {
  const requests = new Map();
  const starts = new Map();
  let terms = [];
  let gradingPeriods = [];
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
    if (!active.length) return {kind:'exams', today};
    const {studyYear, term, start} = active[0];
    const week = 1 + Math.floor((Date.parse(today) - dates(start, 1)[0].getTime()) / 604800000);
    return {kind:'lessons', studyYear, term, week, today};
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
  async function render({weekInfo,student,calendar}) {
    const run=++revision;paint(null);
    if(!weekInfo||!student?.studentID||typeof calendar!=='function')return;
    const key=`${student.studentID}:${weekInfo.studyYear}:${weekInfo.term}`;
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
  function showExamWeek(today, offset) {
    const values = dates(today, 1).map(day => new Date(day.getTime() + offset * 604800000));
    revision++;
    paint(values);
    return values;
  }
  window.unilinkScheduleDates={render,dates,showExamWeek,forStudent,setTerms,gradingPeriods:()=>gradingPeriods,phase,reset(){revision++;requests.clear();starts.clear();setTerms([]);paint(null);}};
})();

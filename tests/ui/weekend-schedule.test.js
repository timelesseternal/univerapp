import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../../assets/js/app.js',import.meta.url),'utf8');
function setup(day,lessons=[]){
  const container={innerHTML:''};
  class Evening extends Date {constructor(){super('2026-11-21T20:00:00+05:00');}getHours(){return 20;}getMinutes(){return 0;}getSeconds(){return 0;}}
  const ctx=vm.createContext({Date:Evening,window:{},document:{getElementById:()=>container},
    SCHEDULE:{[day]:lessons},LESSON_TIMES:{1:{start:'09:00',end:'10:45'}},
    selectedDay:day,realTodayName:day,offlineStudyMode:false,platonusSession:true,scheduleLoadFailed:false,scheduleLoadError:null,
    browsedWeekInfo:{studyYear:2026,term:1,week:12},lastRenderedScreenKey:'',
    weekScheduleCache:{},weekCacheKey:()=> 'test-week',
    isViewingTrueCurrentWeek:()=>true,escapeHtml:value=>String(value),
    getShortDayName:day=>day,timeToMins:time=>{const [h,m]=time.split(':').map(Number);return h*60+m;},
    swapContent:(node,html)=>{node.innerHTML=html;},fillDayOffWeather(){}});
  vm.runInContext(source.slice(source.indexOf('  function dayHasClasses('),source.indexOf('  let currentSection')),ctx);
  vm.runInContext(source.slice(source.indexOf('  const DAY_NAMES_BY_INDEX'),source.indexOf('  function getShortDayName(')),ctx);
  vm.runInContext(source.slice(source.indexOf('  function lessonParts('),source.indexOf('  function renderUmkdSubjects(')),ctx);
  return {ctx,container};
}
for(const day of ['Суббота','Воскресенье']){
  test(`${day}: lessons stay visible after the last class ends`,()=>{
    const {ctx,container}=setup(day,[{пара:'1',sub:'Web-технологии',room:'423'}]);
    ctx.renderSchedule(false);
    assert.match(container.innerHTML,/list-row/);
    assert.match(container.innerHTML,/Web-технологии/);
    assert.match(container.innerHTML,/09:00/);
    assert.doesNotMatch(container.innerHTML,/dayOffWeatherDetail/);
  });
}
test('empty Sunday never suggests Monday from the past loaded week',()=>{
  const {ctx,container}=setup('Воскресенье');
  ctx.SCHEDULE.Понедельник=[{пара:'1',sub:'Прошлый понедельник'}];
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/Сегодня без пар/);
  assert.match(container.innerHTML,/следующую неделю/);
  assert.doesNotMatch(container.innerHTML,/Прошлый понедельник/);
});
test('the last teaching week never suggests a nonexistent next week',()=>{
  const {ctx,container}=setup('Воскресенье');
  ctx.browsedWeekInfo.week=15;
  ctx.renderSchedule(false);
  assert.doesNotMatch(container.innerHTML,/следующую неделю/);
});
test('Saturday can suggest a real Sunday lesson',()=>{
  const {ctx,container}=setup('Суббота');
  ctx.SCHEDULE.Воскресенье=[{пара:'1',sub:'Воскресный предмет'}];
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/Воскресный предмет/);
});

test('only a running lesson on the current week has the side glow',()=>{
  const {ctx,container}=setup('Суббота',[{пара:'1',sub:'Текущая пара'}]);
  ctx.Date=class extends Date { constructor(){super(2026,10,21,10,0);} };
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/lesson-live-aura/);
  assert.match(container.innerHTML,/lesson-progress-bar/);
  ctx.Date=class extends Date { constructor(){super(2026,10,21,10,45);} };
  ctx.renderSchedule(false);
  assert.doesNotMatch(container.innerHTML,/lesson-live-aura/);
  assert.match(container.innerHTML,/Текущая пара/);
});

test('a saved Platonus week can glow after a failed refresh only on the matching device date',()=>{
  const {ctx,container}=setup('Среда');
  const datesSource=readFileSync(new URL('../../assets/js/schedule-dates.js',import.meta.url),'utf8');
  vm.runInContext(datesSource,ctx);
  ctx.trueCurrentWeekInfo=null;
  ctx.userNavigatedWeek=false;
  ctx.updateWeekStepperUI=()=>{};
  ctx.updateStatusBarAndLive=()=>{};
  vm.runInContext(source.slice(source.indexOf('  function schedulePhase('),source.indexOf('  async function currentTimetable(')),ctx);
  vm.runInContext(source.slice(source.indexOf('  let EXAMS_SCHEDULE'),source.indexOf('  let restoringLogin')),ctx);
  vm.runInContext("EXAMS_SCHEDULE=[{subject:'Экзамен по математике', date:'17.12.2026'}, {subject:'Прошедший экзамен',date:'15.12.2026'}]",ctx);
  vm.runInContext(source.slice(source.indexOf('  const PLT_DAY_NAMES'),source.indexOf('  function orderGradeMetrics(')),ctx);
  vm.runInContext(source.slice(source.indexOf('  function buildScheduleEntryFromPlatonus('),source.indexOf('  // One request per account/week')),ctx);
  const entry=ctx.buildScheduleEntryFromPlatonus({selectedStudyYear:2026,selectedTerm:1,selectedWeek:15,
    startSemesterPeriod:'2026-09-01',finishSemesterPeriod:'2026-12-12',
    lessonHours:[{number:37,displayNumber:2,start:'10:55:00',finish:'12:40:00'}],
    timetable:{days:{3:{lessons:{37:{lessons:[{number:37,subjectName:'Текущая пара'}]}}}}}},true);
  ctx.browsedWeekInfo=entry.weekInfo;ctx.weekScheduleCache['test-week']=entry;
  ctx.SCHEDULE=entry.schedule;ctx.LESSON_TIMES=entry.lessonTimes;ctx.scheduleLoadFailed=true;
  ctx.isViewingTrueCurrentWeek=()=>false;
  ctx.Date=Date;
  const realClock=ctx.timetableNow;
  ctx.timetableNow=()=>realClock(new Date(2026,11,9,11,30));
  const phase=ctx.window.unilinkScheduleDates.phase;
  ctx.window.unilinkScheduleDates.phase=entry=>phase(entry,ctx.timetableNow().date);
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/lesson-live-aura/);
  ctx.timetableNow=()=>realClock(new Date(2026,11,16,11,30));
  ctx.renderSchedule(false);
  assert.doesNotMatch(container.innerHTML,/lesson-live-aura|Текущая пара|Прошедший экзамен/);
  assert.doesNotMatch(container.innerHTML,/экзамен|сессия|ближайшая пара/i);
  assert.match(container.innerHTML,/dayOffWeatherDetail/);
  ctx.selectedDay='Четверг';
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/dayOffWeatherDetail/);
  assert.doesNotMatch(container.innerHTML,/list-row|экзамен|сессия/i);
  ctx.userNavigatedWeek=true;
  ctx.selectedDay='Среда';
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/Текущая пара/);
  assert.doesNotMatch(container.innerHTML,/lesson-live-aura|dayOffWeatherDetail/);
  ctx.selectedDay='Четверг';
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/Четверг: пар нет/);
  assert.doesNotMatch(container.innerHTML,/Сегодня без пар|ближайшая пара|экзамен/i);
});

test('schedule failure preserves saved lessons and does not claim an unloaded day is free',()=>{
  const {ctx,container}=setup('Воскресенье',[{пара:'1',sub:'Сохранённая пара'}]);
  ctx.scheduleLoadFailed=true;
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/Сохранённая пара/);
  ctx.browsedWeekInfo=null;
  ctx.SCHEDULE={};
  ctx.scheduleLoadError={code:'login_rate_limit'};
  ctx.renderSchedule(false);
  assert.match(container.innerHTML,/Не удалось загрузить расписание/);
  assert.match(container.innerHTML,/лимит восстановления входа/);
  assert.doesNotMatch(container.innerHTML,/без пар/);
});

test('Sunday selection clears the previous today marker',()=>{
  const marked=new Set(['СБ']);
  const ctx=vm.createContext({Date:class extends Date {constructor(...args){super(...(args.length ? args : [2026,10,22,1,0]));}},selectedDay:'Суббота',realTodayName:'Суббота',
    userNavigatedWeek:false,getShortDayName:()=> 'ВС',document:{querySelectorAll:()=>[{classList:{remove:()=>marked.delete('СБ')}}],
      getElementById:id=>({classList:{add:()=>marked.add(id.slice(4))}})}});
  vm.runInContext(source.slice(source.indexOf('  const DAY_NAMES_BY_INDEX'),source.indexOf('  function getShortDayName(')),ctx);
  vm.runInContext('detectToday(true);',ctx);
  assert.equal(ctx.selectedDay,'Воскресенье');
  assert.deepEqual([...marked],['ВС']);
});
test('selected day highlight follows actual button geometry with seven columns',()=>{
  const indicator={offsetLeft:3,style:{}};
  const ctx=vm.createContext({document:{querySelector:()=>({offsetLeft:265,offsetTop:4,offsetWidth:40,offsetHeight:48}),
    getElementById:id=>id==='dayIndicator'?indicator:{style:{}}}});
  vm.runInContext(source.slice(source.indexOf('  function updateDayIndicator('),source.indexOf('  function initIndicatorsNoAnim(')),ctx);
  ctx.updateDayIndicator();
  assert.equal(indicator.style.transform,'translateX(262px)');
  assert.equal(indicator.style.top,'4px');
  assert.equal(indicator.style.width,'40px');
});

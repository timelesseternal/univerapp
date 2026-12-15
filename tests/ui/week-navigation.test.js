import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../../assets/js/app.js', import.meta.url), 'utf8');
const info = week => ({ studyYear: 2026, term: 1, week });
const oldWeek = () => ({ weekInfo: info(8), lessonTimes: { 1: { start: '08:00', end: '09:50' } },
  schedule: { Понедельник: [{ пара: '1', sub: 'Старая пара', type: 0 }] } });
const emptyResponse = () => ({ selectedStudyYear: 2026, selectedTerm: 1, selectedWeek: 8, timetable: { days: {} } });
function setup() {
  const storage = new Map(), views = [], calls = [], elements = new Map();
  const context = vm.createContext({navigator:{onLine:true},offlineStudyMode:false,
    platonusStudent: { studentID: 7 }, weekScheduleCache: {}, trueCurrentWeekInfo: null,
    browsedWeekInfo: info(7), SCHEDULE: {}, LESSON_TIMES: {}, liveScheduleWeekInfo: null,
    userNavigatedWeek: false, weekStepBusy: false, authGeneration: 1, MAX_TERM_WEEKS: 15, window: {},
    csGet: async key => storage.get(key), csSet: async (key, value) => storage.set(key, value),
    platonusFetch: async path => { calls.push(path); return emptyResponse(); },
    haptic() {}, detectToday() {}, updateStatusBarAndLive() {}, saveCachedStudentData() {}, isViewingTrueCurrentWeek: () => false,
    renderSchedule() { views.push(JSON.parse(JSON.stringify(context.SCHEDULE))); },
    console: { error() {} },
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { disabled: false, classList: { toggle() {},add() {} },
        open:false, showModal(){this.open=true;}, close(){this.open=false;},
        addEventListener(type,fn){this[type]=fn;}, replaceChildren(...items){this.options=items;} });
      return elements.get(id);
    } },
  });
  vm.runInContext(app.slice(app.indexOf('  function normWeekInfo('), app.indexOf('  // ============ КЭШ ДАННЫХ')), context);
  vm.runInContext(app.slice(app.indexOf('  const PLT_DAY_NAMES'), app.indexOf('  function orderGradeMetrics(')), context);
  vm.runInContext(app.slice(app.indexOf('  function updateWeekStepperUI('), app.indexOf('  function updateStatusBarAndLive(')), context);
  return { context, storage, views, calls, elements };
}

function periodPicker() {
  const ui = setup(), ctx = ui.context;
  ctx.Option = class { constructor(text, value){ this.text=text; this.value=String(value); } };
  vm.runInContext(fs.readFileSync(new URL('../../assets/js/schedule-dates.js', import.meta.url),'utf8'),ctx);
  const dates = ctx.window.unilinkScheduleDates;
  dates.render = dates.showCurrentDates = () => {};
  dates.setPeriods({selectedStudyYear:2026,selectedTerm:1,studyYearTermMap:{2025:[1,-1],2026:[1,2,-1,-2]}});
  ctx.schedulePhase = () => ({kind:'break',studyYear:2026,term:1,lastWeek:15,today:'2026-12-15'});
  ctx.trueCurrentWeekInfo = ctx.browsedWeekInfo = info(15);
  ctx.trueCurrentSchedule = {};ctx.trueCurrentLessonTimes = {};
  ctx.liveScheduleWeekInfo = {selectedStudyYear:2026,selectedTerm:1,selectedWeek:15};
  ctx.currentSection='schedule';ctx.realTodayName='Вторник';ctx.selectDay=()=>{};
  vm.runInContext(app.slice(app.indexOf('  function jumpToToday('),app.indexOf('  const refreshingTabs')),ctx);
  ctx.updateWeekStepperUI();
  return {...ui,year:ui.elements.get('scheduleYear'),term:ui.elements.get('scheduleTerm')};
}

test('filter defers requests until Apply, keeps edits across refreshes and discards them on close',async()=>{
  const {context:ctx,year,term,elements,calls}=periodPicker();
  ctx.initScheduleFilter();
  const launch=elements.get('scheduleFilterLaunch'),dialog=elements.get('schedulePeriod');
  const apply=elements.get('schedulePeriodApply');
  assert.equal(dialog.open,false);assert.equal(launch.disabled,false);
  launch.click();assert.equal(dialog.open,true);
  year.value='2025';year.change();assert.equal(apply.disabled,true);
  term.value='-1';term.change({target:term});assert.equal(apply.disabled,false);
  ctx.updateWeekStepperUI();assert.equal(year.value,'2025');assert.equal(term.value,'-1');
  elements.get('schedulePeriodClose').click();assert.equal(dialog.open,false);
  launch.click();assert.equal(year.value,'2026');assert.equal(term.value,'');assert.equal(calls.length,0);
  term.value='2';term.change({target:term});
  await apply.click();assert.equal(dialog.open,false);assert.equal(calls.length,1);
  assert.equal(ctx.browsedWeekInfo.term,2);
  launch.click();elements.get('schedulePeriodReset').click();
  assert.equal(dialog.open,false);assert.equal(ctx.userNavigatedWeek,false);
  assert.equal(elements.get('weekStepLabel').textContent,'Эта неделя');
});

test('picker requests the selected academic period only, honours its weeks, and leaves the journal on the real term',async()=>{
  const {context:ctx,year,term,calls,elements}=periodPicker();
  assert.equal(term.value,'');
  assert.equal(year.value,'2026');
  year.value='2025';ctx.changeScheduleYear();
  assert.deepEqual(Array.from(term.options,o=>o.value),['','1','-1']);
  assert.equal(calls.length,0);
  ctx.platonusFetch=async path=>{
    calls.push(path);
    return {...emptyResponse(),selectedStudyYear:2025,selectedTerm:-1,selectedWeek:calls.length,weekList:[1,2]};
  };
  term.value='-1';await ctx.applySchedulePeriod();
  assert.match(calls[0],/year=2025&term=-1&week=1$/);
  assert.equal(term.value,'-1');
  await ctx.stepWeek(1);await ctx.stepWeek(1);
  assert.equal(calls.length,2);assert.equal(elements.get('weekNextBtn').disabled,true);
  assert.equal(ctx.browsedWeekInfo.week,2);
  assert.equal(ctx.liveScheduleWeekInfo.selectedTerm,1);
  ctx.jumpToToday();
  assert.equal(year.value,'2026');assert.equal(term.value,'');
  assert.equal(elements.get('weekStepLabel').textContent,'Эта неделя');
});

test('switching back to the active term restores its real week instead of fetching week one',async()=>{
  const {context:ctx,term,calls,elements}=periodPicker();
  ctx.schedulePhase=()=>({kind:'lessons',studyYear:2026,term:1,week:15,lastWeek:15});
  ctx.platonusFetch=async path=>{calls.push(path);return {...emptyResponse(),selectedTerm:2,selectedWeek:1};};
  term.value='2';await ctx.applySchedulePeriod();
  assert.equal(ctx.browsedWeekInfo.term,2);
  assert.equal(ctx.browsedWeekInfo.week,1);
  term.value='1';await ctx.applySchedulePeriod();
  assert.equal(ctx.userNavigatedWeek,false);
  assert.equal(elements.get('weekStepLabel').textContent,'Неделя 15');
  assert.equal(term.value,'1');assert.equal(calls.length,1);
});

test('a failed term change restores the old selectors and Today cancels an in-flight switch',async()=>{
  const {context:ctx,year,term,elements}=periodPicker();
  ctx.platonusFetch=async()=>{throw Error('timeout');};
  term.value='2';await ctx.applySchedulePeriod();
  assert.equal(ctx.userNavigatedWeek,false);assert.equal(term.value,'');
  assert.equal(year.disabled,false);assert.match(elements.get('schedulePeriodStatus').textContent,/Не удалось/);
  let finish;
  ctx.platonusFetch=()=>new Promise(resolve=>{finish=resolve;});
  term.value='2';const pending=ctx.applySchedulePeriod();await new Promise(setImmediate);
  assert.equal(elements.get('scheduleFilterLaunch').disabled,true);ctx.jumpToToday();
  finish({...emptyResponse(),selectedTerm:2,selectedWeek:1});await pending;
  assert.equal(ctx.browsedWeekInfo.term,1);assert.equal(ctx.userNavigatedWeek,false);
  assert.equal(elements.get('schedulePeriodStatus').textContent,'');
});

test('the weather screen goes back to week 15 and Today restores the current calendar without requesting week 16',async()=>{
  const {context:ctx,calls,elements}=setup();
  const phase={kind:'break',studyYear:2026,term:1,lastWeek:15,today:'2026-12-15'};
  ctx.schedulePhase=()=>phase;
  ctx.window.unilinkScheduleDates={phase:ctx.schedulePhase,showCurrentDates(){},render(){}};
  ctx.browsedWeekInfo=info(15);
  ctx.platonusFetch=async path=>{calls.push(path);return {...emptyResponse(),selectedWeek:15};};
  ctx.updateWeekStepperUI();
  const label=elements.get('weekStepLabel');
  assert.equal(label.textContent,'Эта неделя');
  assert.equal(elements.get('weekNextBtn').disabled,true);
  await ctx.stepWeek(1);assert.equal(calls.length,0);
  await ctx.stepWeek(-1);
  assert.match(calls[0],/week=15$/);assert.equal(label.textContent,'Неделя 15');
  assert.equal(ctx.userNavigatedWeek,true);
  await ctx.stepWeek(1);assert.equal(calls.length,1);
  ctx.currentSection='schedule';ctx.realTodayName='Вторник';
  ctx.selectDay=()=>ctx.updateWeekStepperUI();
  vm.runInContext(app.slice(app.indexOf('  function jumpToToday('),app.indexOf('  const refreshingTabs')),ctx);
  ctx.jumpToToday();assert.equal(ctx.userNavigatedWeek,false);
  assert.equal(label.textContent,'Эта неделя');
});

test('rapid week taps share the storage lookup and restore the stepper after a network failure', async () => {
  const ui = setup(); let finishStorage, lookups = 0;
  ui.context.csGet = () => { lookups++; return new Promise(resolve => { finishStorage = resolve; }); };
  ui.context.platonusFetch = async path => { ui.calls.push(path); throw new DOMException('timeout', 'TimeoutError'); };
  const first = ui.context.stepWeek(1); await ui.context.stepWeek(1);
  assert.equal(lookups, 1); assert.equal(ui.context.weekStepBusy, true);
  assert.equal(ui.elements.get('weekNextBtn').disabled, true);
  finishStorage(null); await first;
  assert.equal(ui.calls.length, 1); assert.equal(ui.context.weekStepBusy, false);
  assert.equal(ui.elements.get('weekNextBtn').disabled, false);
  assert.equal(ui.context.browsedWeekInfo.week, 7);
});

test('logout during storage lookup prevents old cached data from reaching the new account', async () => {
  const ui = setup(); let finishStorage;
  ui.context.csGet = () => new Promise(resolve => { finishStorage = resolve; });
  const first = ui.context.stepWeek(1);
  // The application logout increments the generation and resets this lock.
  ui.context.authGeneration++; ui.context.platonusStudent = { studentID: 8 }; ui.context.weekStepBusy = false;
  finishStorage(JSON.stringify(oldWeek())); await first;
  assert.equal(ui.views.length, 0); assert.equal(ui.calls.length, 0);
  assert.deepEqual(Object.keys(ui.context.weekScheduleCache), []);
  assert.equal(ui.context.weekStepBusy, false);
});

test('a malformed saved week falls back to the network instead of rendering invalid lessons', async () => {
  const ui = setup();
  ui.storage.set('platonus_week_7-2026-1-8', JSON.stringify({ ...oldWeek(), schedule: { Понедельник: [null] } }));
  await ui.context.stepWeek(1);
  assert.equal(ui.calls.length, 1); assert.deepEqual(ui.views, [{}]);
  assert.equal(ui.context.weekStepBusy, false);
});

test('only a successful empty refresh replaces cached lessons on screen and disk', async () => {
  for (const fails of [true, false]) {
    const ui = setup(); const key = 'platonus_week_7-2026-1-8';
    ui.storage.set(key, JSON.stringify(oldWeek()));
    let finishRefresh;
    ui.context.platonusFetch = () => new Promise((resolve, reject) => {
      finishRefresh = () => fails ? reject(new Error('platonus_unreachable')) : resolve(emptyResponse());
    });
    await ui.context.stepWeek(1);
    assert.equal(ui.views[0].Понедельник[0].sub, 'Старая пара');
    finishRefresh(); await new Promise(setImmediate);
    if (fails) {
      assert.equal(ui.views.length, 1);
      assert.equal(JSON.parse(ui.storage.get(key)).schedule.Понедельник[0].sub, 'Старая пара');
    } else {
      assert.deepEqual(ui.views.at(-1), {});
      assert.deepEqual(JSON.parse(ui.storage.get(key)).schedule, {});
    }
    assert.equal(ui.context.weekStepBusy, false);
  }
});

test('Platonus Sunday lessons survive parsing and week cache validation',async()=>{
  const {context,storage}=setup();
  const response={...emptyResponse(),lessonHours:[{number:1,displayNumber:1,start:'09:00',finish:'10:45'}],
    timetable:{days:{7:{lessons:{1:{lessons:[{number:1,subjectName:'Воскресная пара',groupTypeShortName:'ЛК'}]}}}}}};
  const entry=context.buildScheduleEntryFromPlatonus(response,true,info(8));
  assert.equal(entry.schedule.Воскресенье[0].subjectTitle,'Воскресная пара');
  storage.set('platonus_week_7-2026-1-8',JSON.stringify(entry));
  const restored=await context.loadPersistedWeekEntry('7-2026-1-8');
  assert.equal(restored.schedule.Воскресенье[0].subjectTitle,'Воскресная пара');
});

test('manual navigation shares an in-flight prefetch without changing the viewed week early',async()=>{
  const {context,calls,views}=setup();let finish;
  context.platonusFetch=path=>{calls.push(path);return new Promise(resolve=>{finish=resolve;});};
  const background=context.requestWeekEntry(2026,1,6);
  assert.equal(background,context.requestWeekEntry(2026,1,6));
  const navigation=context.stepWeek(-1);
  await new Promise(setImmediate);
  assert.equal(calls.length,1);assert.equal(context.browsedWeekInfo.week,7);assert.equal(views.length,0);
  finish({...emptyResponse(),selectedWeek:6});
  await Promise.all([background,navigation]);
  assert.equal(context.browsedWeekInfo.week,6);assert.deepEqual(views,[{}]);
});

test('late week requests cannot populate another account and failed requests may be retried',async()=>{
  const {context}=setup();let finish;
  context.platonusFetch=()=>new Promise(resolve=>{finish=resolve;});
  const old=context.requestWeekEntry(2026,1,6);
  context.authGeneration++;context.platonusStudent={studentID:8};
  finish({...emptyResponse(),selectedWeek:6});
  await assert.rejects(old,/session_changed/);
  assert.deepEqual(context.weekScheduleCache,{});
  context.platonusFetch=async()=>{throw new Error('timeout');};
  await assert.rejects(context.requestWeekEntry(2026,1,6),/timeout/);
  context.platonusFetch=async()=>({...emptyResponse(),selectedWeek:6});
  const fresh=await context.requestWeekEntry(2026,1,6);assert.equal(fresh.weekInfo.week,6);
});

test('prefetch fills the correct student and semester cache without rendering or changing selected week',async()=>{
  const {context,storage,views,calls}=setup();let options;
  context.platonusSession='session';context.trueCurrentWeekInfo=info(9);context.liveLoadInFlight=false;
  context.window.unilinkSchedulePrefetch={start:config=>{options=config;}};
  context.startPastWeekPrefetch();
  assert.equal(options.currentWeek,9);assert.equal(options.canRun(),true);
  assert.equal(await options.loadCached(8),false);
  await options.loadWeek(8);
  assert.equal(calls.length,1);assert.ok(storage.has('platonus_week_7-2026-1-8'));
  assert.equal(await options.loadCached(8),true);
  assert.equal(context.browsedWeekInfo.week,7);assert.equal(views.length,0);
  context.weekStepBusy=true;assert.equal(options.canRun(),false);
  context.authGeneration++;assert.equal(options.isCurrent(),false);
});

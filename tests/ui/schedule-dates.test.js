import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../../assets/js/schedule-dates.js',import.meta.url),'utf8');
function setup(){
  const nodes=new Map();
  function element(){return {children:[],textContent:'',setAttribute(){},replaceChildren(...children){this.children=children;},append(child){this.children.push(child);},querySelector(){return null;}};}
  const ctx=vm.createContext({window:{},document:{createElement:element,getElementById(id){if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);}}});
  vm.runInContext(source,ctx);return {api:ctx.window.unilinkScheduleDates,nodes};
}
test('Platonus periods are scoped by year and account, including additional periods and disabled options',async()=>{
  const {api,nodes}=setup();
  api.setPeriods({selectedStudyYear:2026,selectedTerm:1,studyYearList:[{value:2024,disabled:true}],
    studyYearTermMap:{2024:[1],2025:[1,2,-1],2026:['1',2,-1,-2,-3,42,2]},termList:[{value:-1,disabled:true}]});
  assert.deepEqual(JSON.parse(JSON.stringify(api.periods())),{2025:[1,2,-1],2026:[1,2,-2]});
  await api.render({student:{studentID:7},weekInfo:{studyYear:2026,term:-2,week:1},semesterStart:'2027-06-07',
    calendar:()=>assert.fail('extra periods have their own dates')});
  assert.equal(nodes.get('btn-ПН').children[1].textContent,'7');
  api.reset();assert.equal(Object.keys(api.periods()).length,0);
});
test('the last teaching day, break and spring restart follow dated terms',()=>{
  const {api}=setup();
  api.setTerms([
    {studyYear:2026,term:1,periods:[{start:'2026-09-01',end:'2026-12-12'}]},
    {studyYear:2026,term:2,periods:[{start:'2027-01-25',end:'2027-05-08'}]}
  ]);
  const cached={weekInfo:{studyYear:2026,term:1,week:15},semesterStart:'2026-09-01',semesterEnd:'2026-12-12'};
  assert.equal(api.phase(cached,'2026-12-12').week,15);
  for(const date of ['2026-12-13','2026-12-14','2027-01-24']) {
    assert.equal(api.phase(cached,date).kind,'break');
    assert.equal(api.phase(cached,date).lastWeek,15);
  }
  const spring=api.phase(cached,'2027-01-25');
  assert.equal(spring.term,2);assert.equal(spring.week,1);assert.equal(spring.studyYear,2026);
  assert.equal(api.phase(cached,'2027-02-01').week,2);
});
test('an extended semester never creates week 16 and the weather week uses current dates',()=>{
  const {api,nodes}=setup();
  const entry={weekInfo:{studyYear:2026,term:1,week:15},semesterStart:'2026-09-01',semesterEnd:'2026-12-31'};
  assert.equal(api.phase(entry,'2026-12-13').week,15);
  const after=api.phase(entry,'2026-12-14');
  assert.equal(after.kind,'break');
  assert.equal(after.lastWeek,15);
  api.showCurrentDates(after.today);
  assert.equal(nodes.get('btn-ПН').children[1].textContent,'14');
  assert.equal(nodes.get('btn-ВС').children[1].textContent,'20');
  assert.equal(nodes.get('weekStepLabel').children.at(-1).textContent,'14.12–20.12');
});
test('calendar start anchors week twelve and handles year boundaries without using the current day',()=>{
  const {api}=setup();
  assert.deepEqual(Array.from(api.dates('2026-09-01',12),date=>date.toISOString().slice(0,10)),['2026-11-16','2026-11-17','2026-11-18','2026-11-19','2026-11-20','2026-11-21','2026-11-22']);
  assert.equal(api.dates('2026-12-30',2)[0].toISOString().slice(0,10),'2027-01-04');
  assert.equal(api.dates('2026-02-30',1),null);assert.equal(api.dates('2026-09-01',0),null);
});
test('spring restart requests the dated week when the initial route fails or returns autumn',async()=>{
  const {api}=setup();
  const calendar={gradingPeriods:[
    {studyYear:2026,term:2,periods:[{start:'2027-01-25',end:'2027-05-08'}]}
  ]};
  const paths=[];
  const ctx=vm.createContext({platonusStudent:{studentID:7},ensureAuthGeneration(){},trueCurrentWeekInfo:null,
    browsedWeekInfo:null,window:{unilinkScheduleDates:{...api,phase:entry=>api.phase(entry,'2027-01-25')},
      univerAcademic:{loadCalendar:async()=>calendar}},platonusFetch:async path=>{paths.push(path);return {timetable:{days:{}}};}});
  const app=readFileSync(new URL('../../assets/js/app.js',import.meta.url),'utf8');
  vm.runInContext(app.slice(app.indexOf('  function schedulePhase('),app.indexOf('  async function loadLiveStudentData(')),ctx);
  for(const initial of [()=>Promise.reject(Error('403')),()=>Promise.resolve({selectedStudyYear:2026,selectedTerm:1,
    selectedWeek:15,startSemesterPeriod:'2026-09-01',finishSemesterPeriod:'2026-12-12'})]){
    const result=await ctx.currentTimetable(initial(),Promise.resolve({studentID:7}),1);
    assert.equal(result.selectedTerm,2);assert.equal(result.selectedWeek,1);
  }
  assert.deepEqual(paths,Array(2).fill('/api/schedule?studentID=7&year=2026&term=2&week=1'));
});
test('calendar starts in parallel and a matching selected week overrides stale defaults without a second request',async()=>{
  let resolve, calls = 0;
  const initial = new Promise(done => { resolve = done; });
  const ctx = vm.createContext({platonusStudent:{studentID:7}, ensureAuthGeneration(){},
    platonusFetch:()=>assert.fail('duplicate schedule request'), window:{
      univerAcademic:{loadCalendar:async()=>{calls++;return null;}},
      unilinkScheduleDates:{phase:()=>({kind:'lessons',studyYear:2026,term:2,week:1})}
    }});
  const app=readFileSync(new URL('../../assets/js/app.js',import.meta.url),'utf8');
  vm.runInContext(app.slice(app.indexOf('  function schedulePhase('),app.indexOf('  async function loadLiveStudentData(')),ctx);
  const pending = ctx.currentTimetable(initial, null, 1);
  assert.equal(calls, 1);
  resolve({selectedStudyYear:2026,selectedTerm:2,selectedWeek:1,defaultSelectedTerm:1,defaultSelectedWeek:15,
    startSemesterPeriod:'2027-01-25',finishSemesterPeriod:'2027-05-08'});
  const result = await pending;
  assert.equal(result.defaultSelectedTerm,2);
  assert.equal(result.defaultSelectedWeek,1);
  assert.equal(calls,1);
});
test('late calendar results cannot paint the previous week and calendars are isolated by student',async()=>{
  const {api,nodes}=setup();let resolve,calls=0;
  const calendar=()=>{calls++;return new Promise(done=>{resolve=done;});};
  const request=week=>({student:{studentID:7},weekInfo:{studyYear:2026,term:1,week},calendar});
  const old=api.render(request(11));const current=api.render(request(12));await Promise.resolve();
  resolve({studentID:7,gradingPeriods:[{studyYear:2026,term:1,periods:[{start:'2026-09-01'}]}]});
  await Promise.all([old,current]);assert.equal(calls,1);
  assert.equal(nodes.get('btn-ПН').children[1].textContent,'16');
  assert.equal(nodes.get('btn-ВС').children[1].textContent,'22');
  assert.equal(nodes.get('weekStepLabel').children.at(-1).textContent,'16.11–22.11');
  await api.render({...request(12),student:{studentID:8},calendar:async()=>({studentID:7})});
  assert.equal(nodes.get('btn-ПН').children[1].textContent,'—');
});

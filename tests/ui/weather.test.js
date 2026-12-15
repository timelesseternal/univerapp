import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../../assets/js/app.js', import.meta.url), 'utf8');

test('forecast and air quality share concurrent calls separately and failures can retry', async () => {
  const ctx = vm.createContext({CITY_COORDS:{A:{},B:{}}});
  vm.runInContext(source.slice(source.indexOf('  let dayOffWeatherCache'),source.indexOf('  let weatherRequest')),ctx);
  let calls = 0;
  const forecast = async () => ++calls;
  const air = async () => {throw Error('offline');};
  const first = ctx.cityWeather('A',forecast);
  assert.equal(ctx.cityWeather('A',forecast),first);
  await assert.rejects(ctx.cityWeather('A',air), /offline/);
  assert.equal(await ctx.cityWeather('A',forecast),1);
  assert.equal(await ctx.cityWeather('B',forecast),2);
  let retries = 0;
  const retry = async () => { if (!retries++) throw Error('offline'); return 42; };
  await assert.rejects(ctx.cityWeather('B',retry),/offline/);
  assert.equal(await ctx.cityWeather('B',retry),42);
});

test('the solar marker is a separate square sun, never a circle stretched with the chart',()=>{
  const ctx=vm.createContext({platonusStudent:null,escapeHtml:value=>String(value),weatherDescription:()=> 'Ясно'});
  vm.runInContext(source.slice(source.indexOf('  function smartWeatherHtml('),source.indexOf('  async function loadWeather(')),ctx);
  const data={current:{is_day:1,time:150,temperature_2m:10},daily:{sunrise:[100],sunset:[200]}};
  const html=ctx.smartWeatherHtml('Караганда',data);
  const chart=html.match(/<svg class="weather-solar-path"[\s\S]*?<\/svg>/)[0];
  assert.doesNotMatch(chart,/<circle/);
  assert.match(html,/<svg class="[^"]*\bweather-solar-sun\b[^"]*"[^>]*viewBox="0 0 24 24"/);
  const track=html.match(/<div class="weather-solar-track"[\s\S]*?<\/div>/)[0];
  assert.match(track,/weather-solar-path/);assert.match(track,/weather-solar-sun/);
  assert.match(html,/left:58\.13%;top:16\.97%/);
  assert.doesNotMatch(ctx.smartWeatherHtml('Караганда',{...data,current:{...data.current,is_day:0}}),/class="[^"]*\bweather-solar-sun\b/);
});

test('blocked local storage does not break the weather card',()=>{
  const element={innerHTML:''};
  let cascades=0;
  const ctx=vm.createContext({window:{unilinkMotion:{cascade:()=>cascades++}},document:{getElementById:()=>element},
    localStorage:{getItem(){throw new Error('storage blocked');}},smartWeatherHtml:city=>city});
  vm.runInContext(source.slice(source.indexOf('  function lsSafe('),source.indexOf('  // Mirror display data')),ctx);
  vm.runInContext(source.slice(source.indexOf('  let dayOffWeatherCache'),source.indexOf('  let weatherRequest')),ctx);
  ctx.renderDayOffWeatherHtml({});assert.equal(element.innerHTML,'Караганда');assert.equal(cascades,1);
});
test('changing the city refreshes the card and discards an older response', async () => {
  let city = 'A'; const element = { innerHTML: '' }; const pending = [];
  const context = vm.createContext({window:{}, document: { getElementById: () => element }, localStorage: { getItem: () => city }, CITY_COORDS: { A: {}, B: {} }, Date, Promise,
    weatherSkeletonHtml: () => 'Loading', smartWeatherHtml: (name) => name,
    fetchDayWeatherDetails: () => new Promise(resolve => pending.push(resolve)), fetchAirQuality: async () => ({ current: { us_aqi: 20 } }) });
  vm.runInContext(source.slice(source.indexOf('  function lsSafe('), source.indexOf('  // Mirror display data')), context);
  vm.runInContext(source.slice(source.indexOf('  let dayOffWeatherCache'), source.indexOf('  let weatherRequest')), context);
  const old = context.fillDayOffWeather(); city = 'B'; const fresh = context.fillDayOffWeather();
  pending[1]({ current: {} }); await fresh; assert.equal(element.innerHTML, 'B');
  pending[0]({ current: {} }); await old; assert.equal(element.innerHTML, 'B');
  assert.match(source.slice(source.indexOf('  function saveCityAndLoad'), source.indexOf('  const ACCENT_THEMES')), /fillDayOffWeather()/);
});

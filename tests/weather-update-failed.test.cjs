// Weather with a forecast in hand keeps showing it when an update fails.
const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');
const { bordered } = require('./helpers/viewport.cjs');

const { load, makeInputEvent } = shellEnv();
const { WeatherLayer } = load('apps/weather/weather');
const { GrayImage } = load('graphics/image');

const current = { temperatureF: 61, description: 'Partly cloudy', humidityPercent: 60, windSpeedMph: 5, windDirection: 'W',
  condition: null, isDaytime: true, observed: true, timestampMs: Date.now() };
const forecast = Array.from({ length: 8 }, (_, index) => ({ name: `Period ${index}`, temperatureF: 60 + index, shortForecast: 'Cloudy',
  detailedForecast: 'Cloudy.', isDaytime: true, precipitationPercent: null, condition: null }));
const failed = { phase: 'error', status: 'Weather unavailable.', locationName: 'Oakland', source: 'nws' };

function weather(state) {
  let updates = 0;
  const layer = new WeatherLayer(() => state, () => { updates++; });
  const ctx = { stack: { getBaseSize: () => bordered(576, 288), isFocused: () => true } };
  const paint = () => {
    const texts = [];
    const drawText = GrayImage.prototype.drawText;
    GrayImage.prototype.drawText = function (font, x, y, text, value) { texts.push(text); return drawText.call(this, font, x, y, text, value); };
    try { layer.paint(ctx); } finally { GrayImage.prototype.drawText = drawText; }
    return texts.join('\n');
  };
  return { layer, paint, updates: () => updates, send: (type) => layer.handleInput(makeInputEvent({ type, source: 'ring' }), ctx) };
}

test('a failed update leaves the last forecast up, says so, and a tap tries again', () => {
  const { paint, send, updates } = weather({ ...failed, current, forecast });
  const shown = paint();
  assert.match(shown, /Partly cloudy/);
  assert.match(shown, /Period 0/);
  assert.match(shown, /update failed, . retry/);
  assert.doesNotMatch(shown, /Weather unavailable/);
  send('click');
  assert.equal(updates(), 1);
});

test('the forecast still scrolls after a failed update', () => {
  const { layer, paint, send } = weather({ ...failed, current, forecast });
  paint();
  send('scroll-down');
  assert.equal(layer.forecastMenu.selectedIndex, 1);
});

test('with nothing to show, a failure says what is wrong', () => {
  const shown = weather({ ...failed, current: null, forecast: [] }).paint();
  assert.match(shown, /Weather unavailable\./);
  assert.match(shown, /retry/);
});

test('a working forecast shows no failure', () => {
  assert.doesNotMatch(weather({ ...failed, phase: 'ready', current, forecast }).paint(), /failed/);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { timeContext } = require('../../lib/time-context');
test('current date follows the configured timezone across midnight and DST', () => {
    const date = new Date('2026-09-16T23:30:00.000Z');
    assert.match(timeContext(date, 'Europe/London'), /Thursday, 17 September 2026, 00:30 \(12:30 am\)/);
    assert.match(timeContext(date, 'UTC'), /Wednesday, 16 September 2026, 23:30 \(11:30 pm\)/);
    assert.match(timeContext(date, 'Europe/London'), /Timezone: Europe\/London/);
    assert.match(timeContext(new Date('2026-01-16T23:30:00Z'), 'Europe/London'), /Friday, 16 January 2026, 23:30 \(11:30 pm\)/);
});
test('the time has minute precision, no seconds, and she is told to say it exactly', () => {
    // 17:13:05 must never read as "five past five": no seconds, no UTC timestamp.
    const context = timeContext(new Date('2026-12-07T17:13:05.678Z'), 'Europe/London');
    assert.match(context, /Monday, 7 December 2026, 17:13 \(5:13 pm\)/);
    assert.match(context, /say exactly this time to the minute, e\.g\. "It's 5:13 pm\."/);
    assert.match(context, /never round it/);
    assert.doesNotMatch(context, /17:13:05|:05\b|T17:13|UTC timestamp/);
    assert.match(timeContext(new Date('2026-12-07T12:00:59Z'), 'Europe/London'), /12:00 \(12:00 pm\)/);
    assert.match(timeContext(new Date('2026-12-07T00:07:00Z'), 'Europe/London'), /00:07 \(12:07 am\)/);
});

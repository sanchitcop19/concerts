#!/usr/bin/env node
/* Fixture tests for the pure parsers in gmail-to-tickets.gs.
 * Run:  node automation/test_gmail_to_tickets.js
 * Fixtures are synthetic emails in the shape of each sender's
 * confirmations — no real mail, prices, or payment details anywhere. */
'use strict';
const assert = require('assert');
const path = require('path');

const g = require(path.join(__dirname, 'gmail-to-tickets.gs'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

test('Ticketmaster confirmation (HTML body, price never stored)', () => {
  const e = g.parseTicketEmail({
    from: 'Ticketmaster <ticketmaster@ticketmaster.com>',
    subject: 'Your Ticketmaster Order Confirmation for Glass Harbor',
    body: `<p>Order Number: 86-12345/US</p>
      <p>Event: Glass Harbor / Nightjar</p>
      <p>Date: Saturday, January 10, 2027 8:00 PM</p>
      <p>Doors open at 7:00 PM</p>
      <p>Venue: The Fillmore, San Francisco, CA</p>
      <p>Total charged: $89.50 on Visa</p>
      <p><a href="https://www.ticketmaster.com/glass-harbor/event/xyz789?affiliate=x">Tickets</a></p>`,
  });
  assert.deepStrictEqual(e, {
    source: 'ticketmaster', id: '86-12345', artist: 'Glass Harbor / Nightjar',
    date: '2027-01-10', time: '20:00', venue: 'The Fillmore', city: 'San Francisco, CA',
    url: 'https://www.ticketmaster.com/glass-harbor/event/xyz789',
    doors: '19:00', orderRef: '86-12345',
  });
  assert.ok(!JSON.stringify(e).includes('89.50') && !JSON.stringify(e).includes('Visa'));
});

test('AXS confirmation', () => {
  const e = g.parseTicketEmail({
    from: 'AXS <customerservice@axs.com>',
    subject: 'Your AXS Order Confirmation',
    body: `Event: Nightjar
      Date: Friday, January 15, 2027 at 8:00 PM
      Venue: Neptune Theatre
      City: Seattle, WA
      Confirmation Number: AX123456
      https://www.axs.com/events/98765/glass-harbor-tickets`,
  });
  assert.strictEqual(e.source, 'axs');
  assert.strictEqual(e.artist, 'Nightjar');
  assert.strictEqual(e.date, '2027-01-15');
  assert.strictEqual(e.time, '20:00');
  assert.strictEqual(e.venue, 'Neptune Theatre');
  assert.strictEqual(e.city, 'Seattle, WA');
  assert.strictEqual(e.id, 'AX123456');
  assert.strictEqual(e.url, 'https://www.axs.com/events/98765/glass-harbor-tickets');
});

test('SeatGeek order (subject fallback artist)', () => {
  const e = g.parseTicketEmail({
    from: 'SeatGeek <orders@seatgeek.com>',
    subject: 'Your SeatGeek Order #SG987654: Glass Harbor',
    body: `Date: January 16, 2027 7:30 PM
      Venue: The Fillmore
      Location: San Francisco, CA
      Order Number: SG987654
      https://seatgeek.com/glass-harbor-tickets/event/111?x=1`,
  });
  assert.strictEqual(e.source, 'seatgeek');
  assert.strictEqual(e.artist, 'Glass Harbor');
  assert.strictEqual(e.date, '2027-01-16');
  assert.strictEqual(e.time, '19:30');
  assert.strictEqual(e.id, 'SG987654');
  assert.strictEqual(e.url, 'https://seatgeek.com/glass-harbor-tickets/event/111');
});

test('DICE tickets (day-month-year date)', () => {
  const e = g.parseTicketEmail({
    from: 'DICE <no-reply@dice.fm>',
    subject: "You're going to Glass Harbor",
    body: `Event: Glass Harbor
      Sun 17 Jan 2027, 8:00 PM
      Venue: The Fillmore
      https://dice.fm/event/glass-harbor--17-jan-the-fillmore`,
  });
  assert.strictEqual(e.source, 'dice');
  assert.strictEqual(e.date, '2027-01-17');
  assert.strictEqual(e.id, 'glass-harbor--17-jan-the-fillmore');
});

test('Eventbrite order (label-over-line layout)', () => {
  const e = g.parseTicketEmail({
    from: 'Eventbrite <orders@eventbrite.com>',
    subject: 'Order confirmed for Glass Harbor',
    body: `Event
Glass Harbor / Nightjar
Date and time
Saturday, January 23, 2027 8:00 PM
Location
The Fillmore, San Francisco, CA
Order number: 123456789
https://www.eventbrite.com/e/glass-harbor-tickets-123456789`,
  });
  assert.strictEqual(e.source, 'eventbrite');
  assert.strictEqual(e.artist, 'Glass Harbor / Nightjar');
  assert.strictEqual(e.date, '2027-01-23');
  assert.strictEqual(e.venue, 'The Fillmore');
  assert.strictEqual(e.id, '123456789');
});

test('Bandsintown going reminder', () => {
  const e = g.parseTicketEmail({
    from: 'Bandsintown <noreply@bandsintown.com>',
    subject: "You're going to Glass Harbor at The Fillmore",
    body: `Glass Harbor at The Fillmore
Saturday, January 30, 2027 8:00 PM
San Francisco, CA
https://www.bandsintown.com/e/555-glass-harbor`,
  });
  assert.strictEqual(e.source, 'bandsintown');
  assert.strictEqual(e.artist, 'Glass Harbor');
  assert.strictEqual(e.venue, 'The Fillmore');
  assert.strictEqual(e.date, '2027-01-30');
  assert.strictEqual(e.id, '555-glass-harbor');
});

test('Bandsintown marketing mail is not attendance', () => {
  const e = g.parseTicketEmail({
    from: 'Bandsintown <noreply@bandsintown.com>',
    subject: 'Glass Harbor on tour near you',
    body: 'Glass Harbor at The Fillmore\nSaturday, January 30, 2027 8:00 PM',
  });
  assert.strictEqual(e, null);
});

test('unknown sender and show-less mail parse to null', () => {
  assert.strictEqual(g.parseTicketEmail({ from: 'a@b.com', subject: 'Hi', body: 'hello there' }), null);
  assert.strictEqual(g.parseTicketEmail({
    from: 'Ticketmaster <tm@ticketmaster.com>', subject: 'Sale ends soon', body: 'Buy tickets now!',
  }), null);
});

test('parseDateText formats and validation', () => {
  assert.deepStrictEqual(g.parseDateText('2027-01-10 20:00'), { date: '2027-01-10', time: '20:00' });
  assert.deepStrictEqual(g.parseDateText('01/10/2027 8:00 PM'), { date: '2027-01-10', time: '20:00' });
  assert.deepStrictEqual(g.parseDateText('Sat, Jan 10, 2027'), { date: '2027-01-10', time: '' });
  assert.deepStrictEqual(g.parseDateText('10 January 2027 7.30pm'), { date: '2027-01-10', time: '19:30' });
  assert.strictEqual(g.parseDateText('February 30, 2027'), null);
  assert.strictEqual(g.parseDateText('no date here'), null);
});

test('findDoors and htmlToText', () => {
  assert.strictEqual(g.findDoors('Doors 7pm'), '19:00');
  assert.strictEqual(g.findDoors('doors open at 6:45 PM'), '18:45');
  assert.strictEqual(g.findDoors('no doors mentioned'), '');
  assert.strictEqual(g.htmlToText('<p>Tom &amp; Jerry<br>Live</p>'), 'Tom & Jerry\nLive');
});

test('mergeEntries dedupes by orderRef and keeps non-empty old fields', () => {
  const first = g.mergeEntries([], [{
    source: 'ticketmaster', id: 'o1', artist: 'Glass Harbor', date: '2027-01-10',
    time: '20:00', venue: 'The Fillmore', city: '', url: '', orderRef: 'o1',
  }]);
  const second = g.mergeEntries(first.entries, [{
    source: 'ticketmaster', id: 'o1', artist: 'Glass Harbor', date: '2027-01-10',
    time: '', venue: '', city: 'San Francisco, CA', url: 'https://www.ticketmaster.com/x/event/9', orderRef: 'o1',
  }]);
  assert.strictEqual(second.entries.length, 1);
  assert.strictEqual(second.entries[0].venue, 'The Fillmore');
  assert.strictEqual(second.entries[0].city, 'San Francisco, CA');
  assert.ok(second.changed);
  const third = g.mergeEntries(second.entries, [{
    source: 'ticketmaster', id: 'o1', artist: 'Glass Harbor', date: '2027-01-10',
    time: '', venue: '', city: 'San Francisco, CA', url: 'https://www.ticketmaster.com/x/event/9', orderRef: 'o1',
  }]);
  assert.strictEqual(third.changed, false);
});

console.log(`\n${passed} tests passed`);

'use strict';
// Friskrivningen som användaren godkänner första gången appen startas.
const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1; // höj när innebörden ändras, så frågar appen igen
const FILE = path.join(__dirname, '..', 'assets', 'VILLKOR.txt');
const text = () => fs.readFileSync(FILE, 'utf8').trim();

/** Ger true om villkoren är godkända, nu eller tidigare. Godkännandet sparas i inställningarna. */
function accepted(settings, dialog) {
  if (settings.data.terms >= VERSION) return true;
  const answer = dialog.showMessageBoxSync({
    type: 'info', title: 'KogerConnect', message: 'Användarvillkor och friskrivning', detail: text(),
    buttons: ['Jag godkänner', 'Avsluta'], defaultId: 1, cancelId: 1, noLink: true,
  });
  if (answer !== 0) return false;
  settings.data = { ...settings.data, terms: VERSION };
  settings.save();
  return true;
}

module.exports = { accepted, text, VERSION, FILE };

/**
 * The punchline is optional everywhere: without one the meme is made with the reaction picture alone. On WhatsApp the
 * person taps or types "No punchline"; anything else they type is the punchline, exactly as typed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateViralFields } from '../security/request-validation';
import { punchlineFrom } from '../services/whatsapp.service';

describe('an optional punchline', () => {
  it('the viral workflow takes no punchline, or an empty one, as none', () => {
    assert.equal(validateViralFields({}).punchline, '');
    assert.equal(validateViralFields({ punchline: '' }).punchline, '');
    assert.equal(validateViralFields({ punchline: '   ' }).punchline, '');
    assert.equal(validateViralFields({ punchline: '  ఇది నా పంచ్  ' }).punchline, 'ఇది నా పంచ్', 'a real one is only trimmed');
    assert.throws(() => validateViralFields({ punchline: { $ne: '' } }), /punchline must be a string/);
  });

  it('on WhatsApp, "No punchline" (tapped or typed) means none; any other text is the punchline as typed', () => {
    for (const none of ['no punchline', 'No Punchline', 'NO PUNCHLINE', 'without punchline', 'without a punchline', 'no text', 'skip', 'Skip', 'none', '-', '  skip  ']) {
      assert.equal(punchlineFrom(none), '', none);
    }
    for (const words of ['no punchline needed here', 'skip it bro', 'Nonsense', 'ఇది వేరే లెవెల్!', 'none of them']) {
      assert.equal(punchlineFrom(words), words, words);
    }
  });
});

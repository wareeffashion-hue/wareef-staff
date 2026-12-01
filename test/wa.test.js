import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waHasSession } from '../src/wa.js';

test('whatsapp: only a scanned phone counts as a linked session, not files left from an unscanned QR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-auth-'));
  try {
    assert.equal(waHasSession(dir), false, 'no files');
    // what Baileys writes before anyone scans: keys and routing info, but no `me`
    writeFileSync(join(dir, 'creds.json'), JSON.stringify({ registered: false, routingInfo: { type: 'Buffer', data: 'AQI=' } }));
    assert.equal(waHasSession(dir), false, 'half-made link');
    writeFileSync(join(dir, 'creds.json'), '{broken');
    assert.equal(waHasSession(dir), false, 'unreadable file');
    writeFileSync(join(dir, 'creds.json'), JSON.stringify({ me: { id: '966500000001:3@s.whatsapp.net', name: 'Wareef' } }));
    assert.equal(waHasSession(dir), true, 'linked phone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createArtworkLookup } from '../src/data/catalog-artwork';

const answer = () => Response.json({ results: [{ trackName: 'Canción', artistName: 'Artista', artworkUrl100: 'https://is1-ssl.mzstatic.com/image/100x100bb.jpg', previewUrl: 'https://audio-ssl.itunes.apple.com/preview.m4a' }] });
test('parallel artwork consumers share one request and reuse the confirmed result', async () => {
  let calls = 0;
  const lookup = createArtworkLookup(async () => { calls++; await Promise.resolve(); return answer(); });
  const results = await Promise.all([lookup('Canción', 'Artista'), lookup('Canción', 'Artista')]);
  assert.equal(calls, 1);
  assert.equal(results[0]?.artworkUrl, 'https://is1-ssl.mzstatic.com/image/200x200bb.jpg');
  assert.deepEqual(await lookup('Canción', 'Artista'), results[0]);
  assert.equal(calls, 1);
});

test('a missing artwork is cached and temporary network failures can be retried later', async () => {
  let calls = 0, now = 0;
  const missing = createArtworkLookup(async () => { calls++; return Response.json({ results: [] }); }, () => now);
  assert.equal(await missing('Canción', 'Artista'), null);
  assert.equal(await missing('Canción', 'Artista'), null);
  assert.equal(calls, 1);
  now += 11 * 60_000;
  await missing('Canción', 'Artista');
  assert.equal(calls, 2);
  let attempts = 0;
  const failing = createArtworkLookup(async () => { if (++attempts === 1) throw new Error('network'); return answer(); }, () => now);
  assert.equal(await failing('Canción', 'Artista'), null);
  assert.equal(await failing('Canción', 'Artista'), null);
  assert.equal(attempts, 1);
  now += 61_000;
  assert.ok(await failing('Canción', 'Artista'));
});

test('catalog metadata cannot insert unsafe media URLs or a mismatched song', async () => {
  const lookup = createArtworkLookup(async () => Response.json({ results: [{ trackName: 'Canción', artistName: 'Artista', artworkUrl100: 'javascript:alert(1)' }, { trackName: 'Otra canción', artistName: 'Artista', artworkUrl100: 'https://example.test/a.jpg' }] }));
  assert.equal(await lookup('Canción', 'Artista'), null);
});

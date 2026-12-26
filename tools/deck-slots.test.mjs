// Slot machine for Now Playing / Pre-cue / Playlist.
// Run: node --test tools/deck-slots.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const slots = require('../deck-slots.js');

const AAA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BBB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CCC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DDD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function row(id, uuid, title, status) {
  return {
    id: id,
    songUuid: uuid,
    title: title,
    artist: 'A',
    originalUrl: 'https://suno.com/song/' + uuid,
    status: status || 'queued',
    titled: true,
    durationSeconds: 30
  };
}

test('seal parks the next playlist song in Pre-cue, not the song that is playing', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    // The bug: Pre-cue was never a slot, so the "next" row is the song already playing.
    preCue: { id: 'a', songUuid: AAA, title: 'Alpha' },
    tracks: [
      row('a', AAA, 'Alpha', 'queued'),
      row('b', BBB, 'Bravo', 'queued'),
      row('c', CCC, 'Charlie', 'queued')
    ]
  };
  slots.seal(state);
  assert.equal(state.tracks.find((t) => t.id === 'a').status, 'playing');
  assert.equal(state.preCue.id, 'b');
  assert.equal(state.preCue.songUuid, BBB);
  assert.notEqual(state.preCue.songUuid, state.nowPlaying.songUuid);
});

test('each advance plays the Pre-cue song and refills Pre-cue from Playlist', () => {
  const state = {
    nowPlaying: null,
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha'),
      row('b', BBB, 'Bravo'),
      row('c', CCC, 'Charlie')
    ]
  };
  const heard = [];
  for (let i = 0; i < 3; i++) {
    slots.seal(state);
    const cue = state.preCue;
    assert.ok(cue, 'a song is armed in Pre-cue before the advance');
    if (state.nowPlaying) {
      assert.notEqual(cue.id, state.nowPlaying.id);
      assert.notEqual(cue.songUuid, state.nowPlaying.songUuid);
    }
    const track = state.tracks.find((t) => t.id === cue.id);
    slots.commitPlayed(state, track, 1_000 + i);
    heard.push(state.nowPlaying.songUuid);
  }
  assert.deepEqual(heard, [AAA, BBB, CCC]);
  assert.equal(state.tracks.find((t) => t.id === 'a').status, 'played');
  assert.equal(state.tracks.find((t) => t.id === 'b').status, 'played');
  assert.equal(state.tracks.find((t) => t.id === 'c').status, 'playing');
  assert.equal(state.preCue, null);
});

test('a same-uuid copy is not Pre-cue while a different song is still queued', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha', startedAt: 5 },
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('a2', AAA, 'Alpha again'),
      row('b', BBB, 'Bravo'),
      row('c', CCC, 'Charlie')
    ]
  };
  slots.seal(state);
  assert.equal(state.preCue.id, 'b');
  slots.commitPlayed(state, state.tracks.find((t) => t.id === 'b'), 50);
  assert.equal(state.nowPlaying.songUuid, BBB);
  assert.notEqual(state.preCue.songUuid, BBB);
});

test('an intentional repeat can be Pre-cue only when nothing else is left', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('a2', AAA, 'Alpha again')
    ]
  };
  slots.seal(state);
  assert.equal(state.preCue.id, 'a2');
  assert.equal(state.preCue.songUuid, AAA);
});

test('Play Next arms that song as Pre-cue without dropping the previous one from Playlist', () => {
  const state = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: null,
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('b', BBB, 'Bravo'),
      row('c', CCC, 'Charlie')
    ]
  };
  slots.seal(state);
  assert.equal(state.preCue.id, 'b');
  const charlie = state.tracks.find((t) => t.id === 'c');
  charlie.status = 'queued';
  state.preCue = slots.snapshot(charlie);
  slots.seal(state);
  assert.equal(state.preCue.id, 'c');
  assert.equal(state.tracks.find((t) => t.id === 'b').status, 'queued');
  slots.commitPlayed(state, charlie, 80);
  assert.equal(state.nowPlaying.id, 'c');
  assert.equal(state.preCue.id, 'b');
});

test('remote sync cannot put the song playing on this deck back into Pre-cue', () => {
  const local = {
    nowPlaying: { id: 'b', songUuid: BBB, title: 'Bravo', startedAt: 20 },
    preCue: { id: 'c', songUuid: CCC, title: 'Charlie' },
    tracks: [
      row('a', AAA, 'Alpha', 'played'),
      row('b', BBB, 'Bravo', 'playing'),
      row('c', CCC, 'Charlie'),
      row('d', DDD, 'Delta')
    ]
  };
  const remote = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: { id: 'b', songUuid: BBB, title: 'Bravo' },
    tracks: [
      row('a', AAA, 'Alpha', 'playing'),
      row('b', BBB, 'Bravo', 'queued'),
      row('c', CCC, 'Charlie', 'queued'),
      row('d', DDD, 'Delta', 'queued')
    ]
  };
  const out = slots.reconcileRemote(local, remote, { playingLocally: true });
  assert.equal(out.nowPlaying.id, 'b');
  assert.equal(out.nowPlaying.songUuid, BBB);
  assert.ok(out.preCue);
  assert.notEqual(out.preCue.id, 'b');
  assert.notEqual(out.preCue.songUuid, BBB);
  assert.equal(out.preCue.id, 'c');
  assert.equal(out.tracks.find((t) => t.id === 'b').status, 'playing');
});

test('sync with no local Pre-cue still refuses the playing song and arms the next different one', () => {
  const local = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: null,
    tracks: [row('a', AAA, 'Alpha', 'playing'), row('b', BBB, 'Bravo')]
  };
  const remote = {
    nowPlaying: { id: 'a', songUuid: AAA, title: 'Alpha' },
    preCue: { id: 'a', songUuid: AAA, title: 'Alpha' },
    tracks: [row('a', AAA, 'Alpha', 'queued'), row('b', BBB, 'Bravo', 'queued')]
  };
  const out = slots.reconcileRemote(local, remote, { playingLocally: true });
  assert.equal(out.preCue.id, 'b');
  assert.equal(out.tracks.find((t) => t.id === 'a').status, 'playing');
});

test('mixed Suno, YouTube and local audio file tracks preserve trackType and URLs through seal and commitPlayed', () => {
  const yt = { id: 'yt1', songUuid: 'yt-dQw4w9WgXcQ', trackType: 'youtube', youtubeId: 'dQw4w9WgXcQ', title: 'YouTube · dQw4w9WgXcQ', artist: 'YouTube', originalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'queued', titled: true };
  const lf = { id: 'f1', songUuid: 'file-f1', trackType: 'file', fileName: 'tone.wav', fileMime: 'audio/wav', title: 'tone', artist: 'Local Audio', originalUrl: '', status: 'queued', titled: true };
  const state = { nowPlaying: null, preCue: null, tracks: [row('a', AAA, 'Alpha'), yt, lf] };
  slots.seal(state);
  assert.equal(state.preCue.id, 'a');
  assert.equal(state.preCue.trackType, 'suno');
  slots.commitPlayed(state, state.tracks[0], 100);
  assert.equal(state.preCue.id, 'yt1');
  assert.equal(state.preCue.trackType, 'youtube');
  assert.equal(state.preCue.youtubeId, 'dQw4w9WgXcQ');
  assert.equal(state.preCue.originalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  slots.commitPlayed(state, state.tracks[1], 200);
  assert.equal(state.nowPlaying.trackType, 'youtube');
  assert.equal(state.preCue.id, 'f1');
  assert.equal(state.preCue.trackType, 'file');
  assert.equal(state.preCue.originalUrl, '');
  slots.commitPlayed(state, state.tracks[2], 300);
  assert.equal(state.nowPlaying.trackType, 'file');
  assert.equal(state.nowPlaying.fileName, 'tone.wav');
  assert.equal(state.preCue, null);
});

test('v5.0 swapToPreCue: swaps with populated preCue (displaced moves to playlist[0]) and handles null preCue without inserting null', () => {
  const yt = { id: 'yt1', songUuid: 'yt-dQw4w9WgXcQ', trackType: 'youtube', source: 'youtube', youtubeId: 'dQw4w9WgXcQ', title: 'YouTube Track', artist: 'YouTube', originalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'queued', titled: true };
  const lf = { id: 'f1', songUuid: 'file-f1', trackType: 'file', source: 'file', fileName: 'drop.mp3', fileMime: 'audio/mpeg', title: 'drop', artist: 'Local Audio', originalUrl: '', status: 'queued', titled: true };

  // Case A: preCue is null -> promote chosen without inserting null
  const stateNull = {
    nowPlaying: row('np', AAA, 'Now Playing', 'playing'),
    preCue: null,
    tracks: [row('np', AAA, 'Now Playing', 'playing'), row('b', BBB, 'Bravo', 'queued'), yt, lf]
  };
  const rNull = slots.swapToPreCue(stateNull, 'f1');
  assert.equal(rNull.swapped, true);
  assert.equal(rNull.displaced, null);
  assert.equal(stateNull.preCue.id, 'f1');
  assert.equal(stateNull.preCue.source, 'file');
  const remNull = slots.remainingPlaylist(stateNull);
  assert.equal(remNull.some((t) => t === null || t === undefined), false);
  assert.deepEqual(remNull.map((t) => t.id), ['b', 'yt1']);

  // Case B: preCue is populated (f1) -> swap yt1 into preCue, displaced f1 lands at playlist[0]
  const rPop = slots.swapToPreCue(stateNull, 'yt1');
  assert.equal(rPop.swapped, true);
  assert.equal(rPop.displaced.id, 'f1');
  assert.equal(stateNull.preCue.id, 'yt1');
  assert.equal(stateNull.preCue.source, 'youtube');
  const remPop = slots.remainingPlaylist(stateNull);
  assert.equal(remPop.some((t) => t === null || t === undefined), false);
  assert.deepEqual(remPop.map((t) => t.id), ['f1', 'b']);

  // Case C: swap Suno track b into preCue -> displaced yt1 moves to playlist[0], source === 'suno'
  const rSuno = slots.swapToPreCue(stateNull, 'b');
  assert.equal(rSuno.swapped, true);
  assert.equal(stateNull.preCue.id, 'b');
  assert.equal(stateNull.preCue.source, 'suno');
  assert.deepEqual(slots.remainingPlaylist(stateNull).map((t) => t.id), ['yt1', 'f1']);
});


test('v5.1 formatNowPlayingChatLine: Suno, YouTube, local blob:/file:, blank artist, null track', () => {
  // Suno track
  assert.equal(
    slots.formatNowPlayingChatLine({
      title: 'Midnight Kintsugi',
      artist: '@NeonHost',
      canonicalUrl: 'https://suno.com/song/' + AAA
    }),
    'Now Playing: Midnight Kintsugi — @NeonHost | https://suno.com/song/' + AAA
  );

  // YouTube track via url
  assert.equal(
    slots.formatNowPlayingChatLine({
      title: 'Afterparty Drop',
      artist: 'DJ Channel',
      source: 'youtube',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    }),
    'Now Playing: Afterparty Drop — DJ Channel | https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  );

  // Local blob: file omits URL
  assert.equal(
    slots.formatNowPlayingChatLine({
      title: 'House Dub',
      artist: 'Local Audio',
      source: 'file',
      url: 'blob:http://127.0.0.1:8765/1234-5678'
    }),
    'Now Playing: House Dub — Local Audio'
  );

  // file: URL also omitted
  assert.equal(
    slots.formatNowPlayingChatLine({
      title: 'Raw Wav',
      artist: 'Host',
      url: 'file:///C:/music/raw.wav'
    }),
    'Now Playing: Raw Wav — Host'
  );

  // Blank artist omits em-dash segment
  assert.equal(
    slots.formatNowPlayingChatLine({
      title: 'Instrumental Cut',
      artist: '   ',
      canonicalUrl: 'https://suno.com/song/' + BBB
    }),
    'Now Playing: Instrumental Cut | https://suno.com/song/' + BBB
  );

  // Null / undefined / empty title returns empty string
  assert.equal(slots.formatNowPlayingChatLine(null), '');
  assert.equal(slots.formatNowPlayingChatLine(undefined), '');
  assert.equal(slots.formatNowPlayingChatLine({ title: '   ', artist: 'X' }), '');
});

test('v5.1 buildPlayedSunoPayload: resolved suno.com/s/... UUIDs, dedupe in play order, local/YT exclusion, empty guard', () => {
  const played = [
    // Resolved suno.com/s/... via clipId
    {
      title: 'Short Link One',
      artist: '@Alpha',
      url: 'https://suno.com/s/AbCdEf12',
      clipId: AAA,
      startedAt: 1000
    },
    // YouTube track (must be excluded from sunoClipIds)
    {
      title: 'YT Track',
      artist: 'YT',
      source: 'youtube',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      startedAt: 2000
    },
    // Local file (must be excluded from sunoClipIds, blob URL stripped)
    {
      title: 'Local MP3',
      artist: 'Local Audio',
      source: 'file',
      url: 'blob:http://127.0.0.1/local-1',
      startedAt: 3000
    },
    // Duplicate of AAA via sunoId (must dedupe)
    {
      title: 'Short Link One Replay',
      artist: '@Alpha',
      sunoId: AAA.toUpperCase(),
      url: 'https://suno.com/s/AbCdEf12',
      startedAt: 4000
    },
    // Resolved suno.com/s/... via songUuid
    {
      title: 'Short Link Two',
      artist: '@Bravo',
      originalUrl: 'https://suno.com/s/XyZ98765',
      songUuid: BBB,
      startedAt: 5000
    },
    // Direct canonical Suno URL
    {
      title: 'Canonical Three',
      artist: '@Charlie',
      canonicalUrl: 'https://suno.com/song/' + CCC,
      startedAt: 6000
    }
  ];

  const payload = slots.buildPlayedSunoPayload(played, { showTitle: 'Test Show', exportedAt: '2026-12-22T00:00:00.000Z' });
  assert.equal(payload.showTitle, 'Test Show');
  assert.equal(payload.exportedAt, '2026-12-22T00:00:00.000Z');
  assert.deepEqual(payload.sunoClipIds, [AAA, BBB, CCC]);
  assert.equal(payload.tracks.length, 6);
  assert.equal(payload.tracks[2].url, null); // blob: stripped

  // Empty guard: empty array or only non-Suno tracks yields empty sunoClipIds
  assert.deepEqual(slots.buildPlayedSunoPayload([]).sunoClipIds, []);
  assert.deepEqual(
    slots.buildPlayedSunoPayload([
      { title: 'Only YT', source: 'youtube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
      { title: 'Only Local', source: 'file', url: 'blob:http://127.0.0.1/abc' },
      { title: 'Unresolved Short', originalUrl: 'https://suno.com/s/NoUuidYet', songUuid: 'short-NoUuidYet' }
    ]).sunoClipIds,
    []
  );
});

// ---------- ALPHA v5.1: COPY CHAT LINK + PLAYED Bridge helpers ----------

test('alpha: getCanonicalShareUrl maps UUID -> suno.com/song, keeps http(s), returns "" otherwise', () => {
  assert.equal(slots.getCanonicalShareUrl({ songUuid: AAA.toUpperCase(), originalUrl: 'https://suno.com/s/abc' }), 'https://suno.com/song/' + AAA);
  assert.equal(slots.getCanonicalShareUrl({ songUuid: AAA }), 'https://suno.com/song/' + AAA);
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'short-AbCd1234', originalUrl: 'https://suno.com/s/AbCd1234' }), 'https://suno.com/s/AbCd1234');
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'yt-dQw4w9WgXcQ', trackType: 'youtube', youtubeId: 'dQw4w9WgXcQ', originalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'x', originalUrl: 'http://example.test/a' }), 'http://example.test/a');
  // Local files, blob:, file:, javascript:, junk and empty input are not shareable.
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'file-abc123', trackType: 'file', originalUrl: 'blob:http://127.0.0.1/abc' }), '');
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'file-abc123', trackType: 'file', originalUrl: 'https://looks-ok.test/' }), '');
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'x', originalUrl: 'javascript:alert(1)' }), '');
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'x', originalUrl: 'file:///C:/song.mp3' }), '');
  assert.equal(slots.getCanonicalShareUrl({ songUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa' }), ''); // 11 chars in the last group
  assert.equal(slots.getCanonicalShareUrl(null), '');
  assert.equal(slots.getCanonicalShareUrl({}), '');
});

test('alpha: collectPlayedShareUrls copies https:// only, oldest first, deduped', () => {
  const tracks = [
    Object.assign(row('p2', BBB, 'B', 'played'), { startedAt: 200 }),
    Object.assign(row('p1', AAA, 'A', 'played'), { startedAt: 100 }),
    Object.assign(row('p3', AAA, 'A again', 'played'), { startedAt: 300 }),
    { id: 'f1', songUuid: 'file-x1', trackType: 'file', title: 'Local', status: 'played', startedAt: 400, originalUrl: 'blob:http://127.0.0.1/x' },
    { id: 'h1', songUuid: 'zzz', title: 'Plain http', status: 'played', startedAt: 500, originalUrl: 'http://example.test/x' },
    Object.assign(row('q1', CCC, 'Queued', 'queued'), { startedAt: 50 })
  ];
  assert.deepEqual(slots.collectPlayedShareUrls(tracks), ['https://suno.com/song/' + AAA, 'https://suno.com/song/' + BBB]);
  assert.deepEqual(slots.collectPlayedShareUrls([]), []);
  assert.deepEqual(slots.collectPlayedShareUrls(null), []);
});

test('alpha: planPlayedRequeue dedupes, skips active / unlinkable rows, and never mutates state', () => {
  const state = {
    nowPlaying: { id: 'np', songUuid: DDD, title: 'Now' },
    preCue: null,
    tracks: [
      Object.assign(row('np', DDD, 'Now', 'playing'), { startedAt: 900 }),
      Object.assign(row('p1', AAA, 'A', 'played'), { startedAt: 100 }),
      Object.assign(row('p2', BBB, 'B', 'played'), { startedAt: 200 }),
      Object.assign(row('p3', AAA, 'A again', 'played'), { startedAt: 300 }),
      Object.assign(row('p4', CCC, 'C (already queued)', 'played'), { startedAt: 400 }),
      Object.assign(row('p5', DDD, 'Now (played earlier)', 'played'), { startedAt: 50 }),
      { id: 'f1', songUuid: 'file-x1', trackType: 'file', title: 'Local', status: 'played', startedAt: 450 },
      row('q1', CCC, 'C', 'queued')
    ]
  };
  const before = JSON.stringify(state);
  const plan = slots.planPlayedRequeue(state);
  assert.deepEqual(plan.rows.map((t) => t.id), ['p1', 'p2']);
  assert.equal(plan.skippedDuplicate, 1);
  assert.equal(plan.skippedActive, 2);
  assert.equal(plan.skippedNoLink, 1);
  assert.equal(plan.playedCount, 6);
  assert.equal(JSON.stringify(state), before, 'plan is pure');
  const empty = slots.planPlayedRequeue({ nowPlaying: null, preCue: null, tracks: [] });
  assert.equal(empty.playedCount, 0);
  assert.deepEqual(empty.rows, []);
  assert.equal(slots.planPlayedRequeue(null).playedCount, 0);
});

test('beta: deck-slots.js is pure (0 direct localStorage or ZUR zur_state_ accesses, 0 UTF-8 BOM)', async () => {
  const { readFileSync } = await import('node:fs');
  const buf = readFileSync(new URL('../deck-slots.js', import.meta.url));
  assert.notEqual(buf.subarray(0, 3).toString('hex'), 'efbbbf', 'deck-slots.js must have 0 UTF-8 BOM');
  const src = buf.toString('utf8');
  assert.doesNotMatch(src, /localStorage|zur_state_/);
});

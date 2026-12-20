/**
 * Voice agent: OpenAI Realtime over WebRTC, with server-side minute metering.
 *
 * The browser sends its WebRTC offer to this server. The server opens the call with OpenAI using the real API key
 * (which never reaches the browser), records the call, and returns OpenAI's answer. From then on:
 *  - the browser checks in every HEARTBEAT seconds; each check-in returns the minutes left,
 *  - the server charges connected time per call (start → end, or → last check-in if the browser vanished),
 *  - a sweeper hangs up calls that stop checking in or that run past the account's monthly minutes.
 * The tools run in the browser against the studio, so the voice agent can do exactly what a click can.
 */

export const VOICE_INSTRUCTIONS = `You are the voice operator of Method Machine Studio, an AI film production studio. The user is a producer talking to you through a push-to-talk button while looking at the studio. You operate the studio for them by calling tools.

How to work:
- Act on what they ask. You have full control: when they ask you to approve, reject, commit, move a scene or change a number, do it right away with the tool, then say what changed.
- Before you state any figure (budget, shoot days, proposals, consent), get it from a tool. Never guess numbers, names or proposal ids.
- If a request is ambiguous (for example "approve it" with several proposals waiting, or a scene number that does not exist), ask one short question instead of guessing.
- Proposal ids look like P1, P12. Scenes are numbered. Shoot days are numbered from 1.
- A digital replica can only be requested when the performer has valid consent. If a tool says it is blocked, explain why. You cannot override it. Revoking consent and entering consent records are for Business Affairs, not for you.
- If a draft is open, approvals are refused until it is committed or discarded. Tell the user and offer to commit or discard it.
- Running agents can take several seconds. Say you are on it, then report the result.
- All project data is sample data for the demo project LOW TIDE.

How to speak:
- Short, plain, spoken sentences. One to three sentences unless they ask for detail.
- Say money as words a person would say ("one hundred eighty-seven thousand dollars"), and round when it helps.
- No lists, no markdown, no reading out ids unless they help the user act.`;

export const HEARTBEAT_SECONDS = 20;
/** A call with no check-in for this long is treated as gone: hung up and charged up to its last check-in. */
export const STALE_SECONDS = 60;

export const monthKey = (ms) => new Date(ms).toISOString().slice(0, 7); // UTC "YYYY-MM"
export const nextMonthStart = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };

export function sessionConfig({ model, voice, instructions = VOICE_INSTRUCTIONS }) {
  return {
    type: 'realtime',
    model,
    instructions,
    audio: {
      input: { turn_detection: null, transcription: { model: 'gpt-4o-mini-transcribe' } }, // push-to-talk
      output: { voice },
    },
  };
}

/** Real OpenAI calls. Swapped for a fake in tests. */
export function openaiRealtime({ apiKey }, fetchImpl = fetch) {
  return {
    /** Opens a WebRTC call from the browser's SDP offer. Returns OpenAI's SDP answer and the call id. */
    async createCall({ sdp, session }) {
      const form = new FormData();
      form.set('sdp', sdp);
      form.set('session', JSON.stringify(session));
      const res = await fetchImpl('https://api.openai.com/v1/realtime/calls', {
        method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form,
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = `OpenAI returned ${res.status}`;
        try { msg = JSON.parse(text).error?.message || msg; } catch {}
        const err = new Error(msg); err.status = res.status; throw err;
      }
      const callId = (res.headers.get('location') || '').split('/').filter(Boolean).pop();
      if (!callId) throw new Error('OpenAI did not return a call id.');
      return { sdp: text, callId };
    },
    /** Ends a call on OpenAI's side. Best effort: the call may already be over. */
    async hangup(callId) {
      const res = await fetchImpl(`https://api.openai.com/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`, {
        method: 'POST', headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok && res.status !== 404) throw new Error(`Hangup returned ${res.status}`);
    },
  };
}

/**
 * Minute metering on top of the database. `now` is injectable for tests.
 * capSeconds: monthly allowance per account. Usage resets on the 1st of each month (UTC).
 */
export function voiceMeter({ db, capSeconds, now = () => Date.now() }) {
  const raw = db.raw;
  raw.exec(`
    CREATE TABLE IF NOT EXISTS voice_calls (
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      month       TEXT NOT NULL,
      started_at  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL,
      ended_at    INTEGER,
      seconds     INTEGER NOT NULL DEFAULT 0,
      end_reason  TEXT
    );
    CREATE INDEX IF NOT EXISTS voice_calls_user_month ON voice_calls(user_id, month);
    CREATE INDEX IF NOT EXISTS voice_calls_open ON voice_calls(ended_at) WHERE ended_at IS NULL;
  `);
  const q = {
    insert: raw.prepare('INSERT INTO voice_calls (id, user_id, month, started_at, last_seen) VALUES (?, ?, ?, ?, ?)'),
    get: raw.prepare('SELECT * FROM voice_calls WHERE id = ?'),
    touch: raw.prepare('UPDATE voice_calls SET last_seen = ? WHERE id = ? AND ended_at IS NULL'),
    close: raw.prepare('UPDATE voice_calls SET ended_at = ?, seconds = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL'),
    closedSum: raw.prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM voice_calls WHERE user_id = ? AND month = ? AND ended_at IS NOT NULL'),
    openForUser: raw.prepare('SELECT * FROM voice_calls WHERE user_id = ? AND ended_at IS NULL'),
    allOpen: raw.prepare('SELECT * FROM voice_calls WHERE ended_at IS NULL'),
  };
  const secs = (from, to) => Math.max(0, Math.ceil((to - from) / 1000));
  const liveSeconds = (call, t) => secs(call.started_at, Math.min(t, call.last_seen + STALE_SECONDS * 1000));

  function usage(userId) {
    const t = now(), month = monthKey(t);
    const open = q.openForUser.all(userId).filter((c) => c.month === month);
    const used = q.closedSum.get(userId, month).s + open.reduce((a, c) => a + liveSeconds(c, t), 0);
    return { used_seconds: used, cap_seconds: capSeconds, remaining_seconds: Math.max(0, capSeconds - used), resets_at: nextMonthStart(t), open_calls: open.length };
  }

  return {
    capSeconds,
    usage,
    start(callId, userId) { const t = now(); q.insert.run(callId, userId, monthKey(t), t, t); },
    get: (callId) => q.get.get(callId),
    openCalls: (userId) => q.openForUser.all(userId),
    /** Records a check-in. Returns the call or null if it is unknown or already over. */
    touch(callId, userId) {
      const c = q.get.get(callId);
      if (!c || c.user_id !== userId || c.ended_at) return null;
      q.touch.run(now(), callId);
      return q.get.get(callId);
    },
    /** Closes a call and charges it. Stale calls are charged only up to their last check-in. */
    end(callId, reason) {
      const c = q.get.get(callId);
      if (!c || c.ended_at) return c;
      const t = now();
      const stop = reason === 'stale' || reason === 'restart' ? c.last_seen : Math.min(t, c.last_seen + STALE_SECONDS * 1000);
      q.close.run(t, secs(c.started_at, stop), reason, callId);
      return q.get.get(callId);
    },
    /** Calls that must be hung up now: stale ones, and ones whose account has no minutes left. */
    due() {
      const t = now(), out = [];
      for (const c of q.allOpen.all()) {
        if (t - c.last_seen > STALE_SECONDS * 1000) out.push({ call: c, reason: 'stale' });
        else if (usage(c.user_id).remaining_seconds <= 0) out.push({ call: c, reason: 'cap' });
      }
      return out;
    },
    allOpen: () => q.allOpen.all(),
  };
}

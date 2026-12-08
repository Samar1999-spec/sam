/**
 * Voice agent: the server mints a short-lived OpenAI Realtime client secret for an active subscriber.
 * The browser uses it to open a WebRTC call straight to OpenAI; the real API key never leaves the server.
 * The tools themselves run in the browser against the studio, so the voice agent can do exactly what a click can.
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

/** Calls OpenAI to create an ephemeral client secret for a Realtime session. */
export async function createRealtimeSession({ apiKey, model, voice, instructions = VOICE_INSTRUCTIONS }, fetchImpl = fetch) {
  const res = await fetchImpl('https://api.openai.com/v1/realtime/client_secrets', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expires_after: { anchor: 'created_at', seconds: 600 },
      session: {
        type: 'realtime',
        model,
        instructions,
        audio: {
          input: { turn_detection: null, transcription: { model: 'gpt-4o-mini-transcribe' } },
          output: { voice },
        },
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `OpenAI returned ${res.status}`;
    const err = new Error(msg); err.status = res.status; throw err;
  }
  const value = data.value ?? data.client_secret?.value;
  if (!value) throw new Error('OpenAI did not return a client secret.');
  return { clientSecret: value, expiresAt: data.expires_at ?? data.client_secret?.expires_at ?? null, model };
}

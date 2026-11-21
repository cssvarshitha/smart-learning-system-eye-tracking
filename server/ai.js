// Smart reading assistance. Uses Claude when ANTHROPIC_API_KEY is set, otherwise a local
// extractive fallback so the feature still works offline during demos.
import Anthropic from '@anthropic-ai/sdk';
import { syllables } from './analytics.js';

export const aiEnabled = !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
const client = aiEnabled ? new Anthropic() : null;

const SYSTEM = `You are a patient reading tutor inside a school learning app. A student's eye movements showed they had difficulty with a passage.
Write for a school student: short sentences, everyday words, warm tone. No preamble, no markdown headings. Keep the whole answer under 120 words.`;

const TASKS = {
  explain: 'Explain what this passage means, starting with the single most important idea in one plain sentence, then 2-3 sentences on why it matters.',
  simplify: 'Rewrite this passage in simpler language a 10-year-old could follow, keeping every important fact.',
  summarize: 'Summarise this passage in 2-3 short bullet points (use "• ").',
};

export async function assist(mode, text, context = '') {
  if (!TASKS[mode]) throw Object.assign(new Error('Unknown assist mode'), { status: 400 });
  if (!client) return { source: 'offline', text: offline(mode, text) };

  try {
    const res = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 4096,
      output_config: { effort: 'low' },          // short, simple answers: low effort keeps latency down
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',                      // re-run on a fallback model if a safety classifier declines
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: `${TASKS[mode]}\n\n${context ? `Previous paragraph (for context only):\n"""${context}"""\n\n` : ''}Passage:\n"""${text}"""`,
      }],
    });
    if (res.stop_reason === 'refusal') return { source: 'offline', text: offline(mode, text) };
    const out = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    return { source: 'claude', text: out || offline(mode, text) };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) console.warn('[ai] invalid ANTHROPIC_API_KEY, using offline mode');
    else if (err instanceof Anthropic.RateLimitError) console.warn('[ai] rate limited, using offline mode');
    else if (err instanceof Anthropic.APIError) console.warn(`[ai] API error ${err.status}: ${err.message}`);
    else console.warn('[ai] request failed:', err.message);
    return { source: 'offline', text: offline(mode, text) };
  }
}

// Extractive fallback: pick the most informative sentences and flag long words.
export function offline(mode, text) {
  const sentences = text.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) || [text];
  const freq = {};
  for (const w of text.toLowerCase().match(/[a-z']{4,}/g) || []) freq[w] = (freq[w] || 0) + 1;
  const score = (s) => (s.toLowerCase().match(/[a-z']{4,}/g) || []).reduce((n, w) => n + freq[w], 0) / Math.sqrt(s.length + 1);
  const top = sentences.map((s, i) => ({ s, i, v: score(s) })).sort((a, b) => b.v - a.v).slice(0, mode === 'summarize' ? 3 : 2).sort((a, b) => a.i - b.i);
  const hard = [...new Set((text.match(/[A-Za-z]{7,}/g) || []).filter((w) => syllables(w) >= 3).map((w) => w.toLowerCase()))].slice(0, 5);
  const keyLines = top.map((t) => '• ' + t.s).join('\n');
  const words = hard.length ? `\n\nWords to look up: ${hard.join(', ')}.` : '';
  const lead = { explain: 'Key ideas in this passage:', simplify: 'The main points, step by step:', summarize: 'Summary:' }[mode];
  return `${lead}\n${keyLines}${words}\n\n(Offline mode — add an ANTHROPIC_API_KEY to get full AI explanations.)`;
}

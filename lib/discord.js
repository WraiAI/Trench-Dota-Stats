// Posts text to a Discord channel webhook. The URL lives in .env and never reaches the browser.
const WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export const webhookConfigured = () => WEBHOOK.test(process.env.DISCORD_WEBHOOK_URL || '');

export async function postToDiscord(text) {
  const url = process.env.DISCORD_WEBHOOK_URL || '';
  if (!WEBHOOK.test(url)) throw new Error('DISCORD_WEBHOOK_URL is missing or not a Discord webhook URL. Add it to .env and restart.');
  const res = await fetch(url + '?wait=true', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
    // allowed_mentions: a player called "@everyone" must not ping the server.
    body: JSON.stringify({ username: 'Trench Dota Stats', content: text.slice(0, 1990), allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) throw new Error(`Discord replied ${res.status}`);
  return true;
}

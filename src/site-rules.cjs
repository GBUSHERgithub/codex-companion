'use strict';

const { isIP } = require('node:net');
const { URL, domainToASCII } = require('node:url');
const { Script } = require('node:vm');

function group(id, label, domains, defaultRoute = 'normal') {
  return Object.freeze({ id, label, domains: Object.freeze(domains.split(' ')), defaultRoute });
}

// Keep shared domains assigned to a single service. Avoid rules covering all
// Google or Meta sites just because a service uses some of their infrastructure.
const GROUPS = Object.freeze([
  group('chatgpt', 'ChatGPT / OpenAI', 'chatgpt.com openai.com oaistatic.com oaiusercontent.com', 'ai'),
  group('copilot', 'Microsoft Copilot', 'copilot.com copilot.microsoft.com copilot.cloud.microsoft', 'ai'),
  group('claude', 'Claude', 'claude.ai anthropic.com claudeusercontent.com', 'ai'),
  group('gemini', 'Gemini', 'gemini.google.com aistudio.google.com generativelanguage.googleapis.com', 'ai'),
  group('perplexity', 'Perplexity', 'perplexity.ai pplx.ai', 'ai'),
  group('youtube', 'YouTube', 'youtube.com youtu.be youtube-nocookie.com googlevideo.com ytimg.com youtubei.googleapis.com youtube.googleapis.com', 'main'),
  group('telegram', 'Telegram Web', 'telegram.org telegram.me t.me telegra.ph telesco.pe', 'main'),
  group('instagram', 'Instagram', 'instagram.com cdninstagram.com', 'main'),
  group('discord', 'Discord', 'discord.com discord.gg discordapp.com discordapp.net discord.media', 'main'),
  group('facebook', 'Facebook / Messenger', 'facebook.com facebook.net fb.com fbcdn.net messenger.com'),
  group('threads', 'Threads', 'threads.net threads.com'),
  group('whatsapp', 'WhatsApp Web', 'whatsapp.com whatsapp.net'),
  group('x', 'X / Twitter', 'x.com twitter.com t.co twimg.com'),
  group('linkedin', 'LinkedIn', 'linkedin.com licdn.com'),
  group('snapchat', 'Snapchat', 'snapchat.com sc-cdn.net snapkit.com'),
  group('spotify', 'Spotify', 'spotify.com scdn.co spotifycdn.com'),
  group('twitch', 'Twitch', 'twitch.tv ttvnw.net jtvnw.net twitchcdn.net'),
  group('reddit', 'Reddit', 'reddit.com redd.it redditstatic.com redditmedia.com'),
  group('tiktok', 'TikTok', 'tiktok.com tiktokcdn.com tiktokv.com'),
  group('signal', 'Signal', 'signal.org signal.art'),
  group('viber', 'Viber', 'viber.com')
]);

function defaults() {
  return { groups: Object.fromEntries(GROUPS.map(g => [g.id, g.defaultRoute])), custom: [] };
}

const badDomain = () => new Error('Укажи публичный домен или ссылку HTTP/HTTPS без логина и пароля.');
const protectedName = /(?:^|\.)(?:localhost|localdomain|local|internal|lan|intranet|corp|home|arpa)$/;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// This list belongs to the local Windows session, never to an exported profile.
// Reject malformed configuration instead of silently dropping an exception.
function protectedDomains() {
  const raw = process.env.COMPANION_PROTECTED_DOMAINS || '';
  if (!raw.trim()) return [];
  const invalid = () => new Error('Проверь COMPANION_PROTECTED_DOMAINS. Укажи домены через запятую без пути и протокола.');
  const entries = raw.split(',');
  if (entries.length > 64 || raw.length > 8192) throw invalid();
  return entries.map(value => {
    const item = value.trim();
    if (!item || /[\s\/\\@:#?%*\x00-\x1f\x7f]/.test(item)) throw invalid();
    const name = domainToASCII(item).toLowerCase().replace(/\.$/,'');
    const labels = name.split('.');
    if (name.length > 253 || labels.length < 2 || isIP(name) || !labels.every(s => label.test(s)) ||
        !/^[a-z]/.test(labels.at(-1))) throw invalid();
    return name;
  });
}

function reserved(name, domains) {
  return protectedName.test(name) || domains.some(zone => name === zone || name.endsWith('.' + zone));
}

function normalizeDomain(input) {
  if (typeof input !== 'string' || input.length > 4096) throw badDomain();
  let raw = input.trim();
  if (!raw || /[\x00-\x1f\x7f\\]/.test(raw)) throw badDomain();
  if (/^https?:\/\//i.test(raw)) {
    const authority = raw.slice(raw.indexOf('//') + 2).split(/[/?#]/, 1)[0];
    if (!authority || authority.includes('@')) throw badDomain();
    let url;
    try { url = new URL(raw); } catch { throw badDomain(); }
    if (url.username || url.password) throw badDomain();
    raw = url.hostname;
  } else if (/[/@:#?%\s]/.test(raw)) throw badDomain();
  const host = domainToASCII(raw).toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  if (host.length > 253 || isIP(host) || labels.length < 2 || !labels.every(s => label.test(s)) ||
      !/^[a-z]/.test(labels.at(-1))) throw badDomain();
  if (reserved(host, protectedDomains())) throw new Error('Рабочие и локальные адреса используют правила Windows.');
  return host;
}

const record = v => Object.prototype.toString.call(v) === '[object Object]';
const validRoute = v => v === 'normal' || v === 'main' || v === 'ai';
function normalize(rules) {
  if (!record(rules) || !record(rules.groups) || !Array.isArray(rules.custom) ||
      Object.keys(rules).some(k => k !== 'groups' && k !== 'custom')) throw new Error('Проверь список сайтов.');
  const { groups, custom } = defaults();
  for (const [id, route] of Object.entries(rules.groups)) {
    if (!Object.hasOwn(groups, id) || !validRoute(route)) throw new Error('Проверь сервис и его маршрут.');
    groups[id] = route;
  }
  if (rules.custom.length > 50) throw new Error('Можно добавить до 50 доменов.');
  const unique = new Set();
  for (const item of rules.custom) {
    if (!record(item) || !validRoute(item.route) || Object.keys(item).some(k => k !== 'host' && k !== 'route'))
      throw new Error('Проверь домен и его маршрут.');
    const host = normalizeDomain(item.host);
    if (unique.has(host)) throw new Error('Этот домен уже добавлен. Измени его маршрут в списке.');
    unique.add(host);
    custom.push({ host, route: item.route });
  }
  return { groups, custom };
}

function lookupTable(rules) {
  const exclude = protectedDomains();
  const { groups, custom } = normalize(rules);
  const table = Object.create(null);
  for (const service of GROUPS) for (const host of service.domains) {
    if (!reserved(host, exclude)) table[host] = groups[service.id];
  }
  // A custom rule may override a preset, including explicitly opting out.
  for (const { host, route } of custom) table[host] = route;
  // A parent rule must not capture protected descendants in the browser PAC.
  for (const suffix of exclude) table[suffix] = 'normal';
  return table;
}

// Also embedded in the browser PAC. Keep this self-contained and ES3 compatible.
// Walk from the exact hostname to parent domains, skipping bare top-level names.
function matchRoute(host, table) {
  var name = String(host).toLowerCase().replace(/\.$/, '');
  var dot = name.indexOf('.');
  while (dot > 0) {
    if (Object.prototype.hasOwnProperty.call(table, name)) return table[name];
    name = name.slice(dot + 1);
    dot = name.indexOf('.');
  }
  return 'normal';
}

function routeFor(host, rules) {
  let name;
  try { name = normalizeDomain(host); } catch { return 'normal'; }
  return matchRoute(name, lookupTable(rules));
}

const badPac = () => new Error('Не удалось распознать исходные правила прокси Windows.');
function checkPac(source) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 1024 * 1024 ||
      source.includes('\0') || source.includes('/* Companion-Mini:Sites */')) throw badPac();
  const resolver = /\bfunction\s+FindProxyForURL\s*\(\s*[$\w]+\s*,\s*[$\w]+\s*\)\s*\{/g;
  if (source.match(resolver)?.length !== 1) throw badPac();
  // Compile only. Never evaluate downloaded code. A declaration at script scope
  // conflicts with a lexical binding of the same name. This also rejects matches
  // that occur only inside comments, strings, or a nested function.
  try { new Script(source); } catch { throw badPac(); }
  try { new Script(source + '\n;let FindProxyForURL;'); }
  catch (error) { if (error instanceof SyntaxError) return; }
  throw badPac();
}

function makePac(corporate, rules, ports) {
  const { main, ai } = ports || {};
  if (main === ai || ![main, ai].every(p => Number.isInteger(p) && p > 0 && p <= 65535))
    throw new Error('Проверь локальные порты для обоих VPS.');
  const original = corporate === null ? 'function FindProxyForURL(url, host) { return "DIRECT"; }' : corporate;
  if (corporate !== null) checkPac(original);
  const table = JSON.stringify(lookupTable(rules));
  // Preserve the original script and its global scope. The closure builds the
  // lookup once per loaded PAC and passes the original URL and hostname through.
  return original + '\n/* Companion-Mini:Sites */\n' +
    ';FindProxyForURL = (function (original, table) {\n' + matchRoute.toString() + '\n' +
    '  return function (url, host) {\n' +
    '    switch (matchRoute(host, table)) {\n' +
    '      case "main": return "PROXY 127.0.0.1:' + main + '";\n' +
    '      case "ai": return "PROXY 127.0.0.1:' + ai + '";\n' +
    '      default: return original.call(this, url, host);\n' +
    '    }\n' +
    '  };\n' +
    '})(FindProxyForURL, ' + table + ');\n';
}

module.exports = { GROUPS, defaults, normalize, normalizeDomain, routeFor, makePac, checkPac, protectedDomains };

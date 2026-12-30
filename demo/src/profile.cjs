'use strict';

// Pure data checks. Importing a file cannot resolve a host, open an application
// or change Windows settings. Local file associations stay on this computer.
const { isIP } = require('node:net');
const { domainToASCII } = require('node:url');

const FORMAT = 'companion-demo';
const VERSION = 1;
const MAX_BYTES = 128 * 1024;
const hiddenChars = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u;
const localSuffix = /(?:^|\.)(?:localhost|localdomain|local|lan|home|corp|internal|intranet|private|arpa|onion|alt|test|invalid|example)$/;
const invalidHost = () => new Error('Укажи IP-адрес или полное имя сервера без порта, логина и пути.');
const invalidSite = () => new Error('Укажи публичное имя сайта или ссылку HTTP или HTTPS без данных для входа.');

function domain(raw) {
  if (!raw || /[\s\\/#:@%?[\]]/u.test(raw) || hiddenChars.test(raw)) return '';
  const name = domainToASCII(raw).toLowerCase().replace(/\.$/, '');
  if (name.length > 253 || !name.includes('.') || localSuffix.test(name) || isIP(name)) return '';
  const labels = name.split('.');
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return '';
  return /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(labels.at(-1)) ? name : '';
}

function normalizeHost(value) {
  if (typeof value !== 'string' || value.length > 1024 || hiddenChars.test(value)) throw invalidHost();
  const host = value.trim();
  if (isIP(host) === 4) return host;
  const v6 = host.startsWith('[') && host.endsWith(']') ? host.slice(1,-1) : host;
  if (!v6.includes('%') && isIP(v6) === 6) return new URL('http://[' + v6 + ']').hostname.slice(1,-1);
  const name = domain(host);
  if (!name) throw invalidHost();
  return name;
}

function normalizeSite(value) {
  if (typeof value !== 'string' || value.length > 8192 || hiddenChars.test(value)) throw invalidSite();
  const raw = value.trim();
  const stripped = raw.replace(/^https?:\/\//i, '');
  const authority = stripped.split(/[/?#]/,1)[0];
  if (!authority || /[\s\\@%]/.test(authority) || raw.includes('\\') || authority.endsWith(':')) throw invalidSite();
  let url;
  try { url = new URL('https://' + stripped); } catch { throw invalidSite(); }
  const name = domain(url.hostname);
  if (!name || url.username || url.password) throw invalidSite();
  return name;
}

function routeFor(value, sites = []) {
  const host = normalizeSite(value);
  let length = 0, route = 'system';
  for (const entry of sites) {
    const name = normalizeSite(entry?.domain);
    if (name.length > length && (host === name || host.endsWith('.' + name))) {
      if (!['system','main','ai'].includes(entry.route)) throw Error('Неизвестный маршрут сайта.');
      route = entry.route;
      length = name.length;
    }
  }
  return route;
}

function nameOf(value) {
  if (typeof value !== 'string' || value.length > 160 || hiddenChars.test(value)) throw Error('Проверь название в профиле.');
  const name = value.trim().normalize('NFC');
  if (!name || [...name].length > 80 || /[\\/:@<>]|(?:password|пароль|token|secret|ключ)\s*=|[a-z0-9+_-]{48,}/i.test(name)) {
    throw Error('Укажи короткое название до 80 символов без путей, ссылок и данных для входа.');
  }
  return name;
}

function fields(item, required, importing) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || required.some(key => !Object.hasOwn(item,key))) {
    throw Error('В профиле не хватает обязательных полей.');
  }
  if (importing && Object.keys(item).some(key => !required.includes(key))) {
    throw Error('В профиле есть лишние поля. Импортируй файл, созданный в Companion Demo.');
  }
}

function compact(data, importing) {
  fields(data, importing ? ['format','version','servers','apps','sites'] : ['servers','apps','sites'], importing);
  if (importing && (data.format !== FORMAT || data.version !== VERSION)) {
    throw Error('Эта версия профиля не поддерживается. Выбери профиль Companion Demo версии 1.');
  }
  const { servers, apps, sites } = data;
  if (!Array.isArray(servers) || servers.length > 2) throw Error('В профиле может быть не более двух серверов.');
  if (!Array.isArray(apps) || apps.length > 128) throw Error('В профиле может быть не более 128 приложений.');
  if (!Array.isArray(sites) || sites.length > 256) throw Error('В профиле может быть не более 256 правил сайтов.');

  const result = {format:FORMAT, version:VERSION, servers:[], apps:[], sites:[]};
  const routes = new Set(['system']);
  for (const row of servers) {
    fields(row,['id','name','host','port'],importing);
    const {id, port} = row;
    if (!['main','ai'].includes(id) || routes.has(id)) throw Error('Проверь список серверов. Каждый сервер должен встречаться один раз.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Порт сервера должен быть числом от 1 до 65535.');
    const host = normalizeHost(row.host);
    result.servers.push({id,name:nameOf(row.name),host,port});
    routes.add(id);
  }
  if (routes.has('ai') && !routes.has('main')) throw Error('Сначала добавь основной сервер.');
  result.servers.sort((a,b) => a.id === b.id ? 0 : a.id === 'main' ? -1 : 1);
  const ids = new Set(), domains = new Set();
  for (const row of apps) {
    fields(row,['id','name','route'],importing);
    const {id, route} = row;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || ['constructor','prototype'].includes(id)) {
      throw Error('Проверь идентификатор приложения.');
    }
    if (ids.has(id)) throw Error('В профиле повторяется приложение.');
    if (!routes.has(route)) throw Error('Для приложения выбран маршрут, которого нет в профиле.');
    ids.add(id);
    result.apps.push({id,name:nameOf(row.name),route});
  }
  for (const row of sites) {
    fields(row,['domain','route'],importing);
    const {route} = row;
    if (importing && (typeof row.domain !== 'string' || /[:\\/?#@]/.test(row.domain))) {
      throw Error('Для сайта в профиле укажи только домен без полной ссылки.');
    }
    const site = normalizeSite(row.domain);
    if (domains.has(site)) throw Error('В профиле повторяется правило сайта.');
    if (!routes.has(route)) throw Error('Для сайта выбран маршрут, которого нет в профиле.');
    domains.add(site);
    result.sites.push({domain:site, route});
  }
  return result;
}

function checkSize(text) {
  if (typeof text !== 'string') throw Error('Не удалось прочитать профиль. Выбери текстовый файл Companion Demo.');
  if (text.length > MAX_BYTES || Buffer.byteLength(text,'utf8') > MAX_BYTES) throw Error('Размер профиля не должен превышать 128 КБ.');
}

// JSON.parse keeps only the last occurrence of a key. Check tokens after
// parsing valid JSON so even escaped key aliases cannot conceal extra fields.
function checkKeys(text) {
  const stack = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      if (stack.length >= 3) throw Error('Некорректная структура профиля.');
      stack.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (stack.at(-1)) {
      let next = match.index + token.length;
      while (/\s/.test(text[next] || '')) next++;
      if (text[next] !== ':') continue;
      const key = JSON.parse(token);
      if (stack.at(-1).has(key)) throw Error('В профиле повторяется поле.');
      stack.at(-1).add(key);
    }
  }
}

function parseProfile(text) {
  checkSize(text);
  const source = text.replace(/^\uFEFF/,'');
  let data;
  try { data = JSON.parse(source); } catch { throw Error('Не удалось разобрать профиль. Проверь формат файла.'); }
  checkKeys(source);
  return compact(data,true);
}

function serializeProfile(data) {
  const text = JSON.stringify(compact(data,false), null, 2) + '\n';
  checkSize(text);
  return text;
}

module.exports = {normalizeHost, normalizeSite, routeFor, parseProfile, serializeProfile};

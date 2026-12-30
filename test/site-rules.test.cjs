'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
// Keep the tests independent of the developer's or CI runner's network.
process.env.COMPANION_PROTECTED_DOMAINS = 'corp.example.org';
const { GROUPS, defaults, normalize, normalizeDomain, routeFor, makePac } = require('../src/site-rules.cjs');

const ports = { main: 18899, ai: 18900 };
const endpoints = { main: 'PROXY 127.0.0.1:18899', ai: 'PROXY 127.0.0.1:18900' };
// Tests run only these synthetic scripts. No system PAC is loaded.
const original = [
  'var count = 0;',
  'function FindProxyForURL (url, host) {',
  '  count++;',
  '  return host + " via " + url;',
  '}',
  '// End of fixture'
].join('\r\n');
function fixture(pac) {
  const context = vm.createContext({});
  vm.runInContext(pac, context, { timeout: 1000 });
  return context;
}

test('The 21 service defaults use the requested VPS and cover their own subdomains only', () => {
  const rules = defaults();
  assert.equal(GROUPS.length, 21);
  assert.equal(Object.keys(rules.groups).length, 21);
  assert.deepEqual(GROUPS.filter(g => g.defaultRoute === 'ai').map(g => g.id).sort(),
    ['chatgpt', 'claude', 'copilot', 'gemini', 'perplexity']);
  assert.deepEqual(GROUPS.filter(g => g.defaultRoute === 'main').map(g => g.id).sort(),
    ['discord', 'instagram', 'telegram', 'youtube']);
  const ctx = fixture(makePac(original, rules, ports));
  const seen = new Set();
  for (const { domains, defaultRoute } of GROUPS) {
    for (const domain of domains) {
      assert.equal(normalizeDomain(domain), domain);
      assert(!seen.has(domain));
      seen.add(domain);
      for (const host of [domain, 'Sub.' + domain.toUpperCase() + '.']) {
        assert.equal(routeFor(host, rules), defaultRoute);
        assert.equal(ctx.FindProxyForURL('u', host), endpoints[defaultRoute] || host + ' via u');
      }
    }
  }
  for (const host of ['notopenai.com', 'youtube.com.example.org', 'fakechatgpt.com', 'google.com', 'mail.google.com']) {
    assert.equal(routeFor(host, rules), 'normal');
    assert.equal(ctx.FindProxyForURL('url', host), host + ' via url');
  }
  rules.groups.youtube = 'ai';
  assert.equal(defaults().groups.youtube, 'main');
});

test('existing profiles inherit Copilot only, without capturing Microsoft login, Office, Bing or GitHub', () => {
  const old=defaults();
  delete old.groups.copilot;
  old.groups.youtube='normal';
  old.custom.push({host:'private.example',route:'main'});
  const next=normalize(old);
  assert.deepEqual(next.groups,{...old.groups,copilot:'ai'});
  assert.deepEqual(next.custom,old.custom);
  const browser=fixture(makePac(original,next,ports));
  for(const host of ['copilot.microsoft.com','copilot.com','www.copilot.com','cdn.copilot.microsoft.com','copilot.cloud.microsoft']){
    assert.equal(routeFor(host,next),'ai');
    assert.equal(browser.FindProxyForURL('url',host),endpoints.ai);
  }
  for(const host of ['microsoft.com','m365.cloud.microsoft','login.microsoftonline.com','login.live.com','office.com','bing.com','github.com','githubcopilot.com','notcopilot.com']){
    assert.equal(browser.FindProxyForURL('url',host),host+' via url');
  }
});

test('Both resolvers prefer the longest suffix and a custom rule at the same domain, including normal exceptions', () => {
  const rules = defaults();
  rules.custom = [
    { host: 'google.com', route: 'main' },
    { host: 'www.google.com', route: 'normal' },
    { host: 'chatgpt.com', route: 'main' },
    { host: 'images.chatgpt.com', route: 'normal' },
    { host: 'safe.images.chatgpt.com', route: 'ai' }
  ];
  const ctx = fixture(makePac(null, rules, ports));
  for (const [host, choice] of [
    ['google.com', 'main'], ['Gemini.Google.com.', 'ai'], ['www.google.com','normal'],
    ['chatgpt.com','main'], ['a.images.chatgpt.com','normal'], ['x.safe.images.chatgpt.com','ai']
  ]) {
    assert.equal(routeFor(host, rules), choice);
    assert.equal(ctx.FindProxyForURL('url', host), endpoints[choice] || 'DIRECT');
  }
});

test('Input supports HTTPS and international domains, discarding URL paths and query strings', () => {
  const host = 'xn--b1agh1afp.xn--p1ai';
  assert.equal(normalizeDomain('  Привет.РФ.  '), host);
  assert.equal(normalizeDomain('HTTP://EXAMPLE.ORG:8080/a?b=c#d'), 'example.org');
  const item = { host: 'https://Привет.рф/account/profile?id=123#private', route: 'ai' };
  const rules = normalize({ groups: {}, custom: [item] });
  assert.deepEqual(rules.custom, [{host, route:'ai'}]);
  assert.deepEqual(normalize(rules), rules);
  assert.equal(routeFor('привет.рф', rules), 'ai');
  const source = makePac(null, {groups:{},custom:[item]}, ports);
  assert.doesNotMatch(source, /account|profile|id=123|private/);
  assert.equal(fixture(source).FindProxyForURL('url', host), endpoints.ai);
});

test('Local and corporate addresses stay with the original PAC and cannot be selected as custom rules', () => {
  const rules = defaults();
  for (const id of Object.keys(rules.groups)) rules.groups[id] = 'ai';
  const script = makePac(original, rules, ports);
  assert(script.startsWith(original));
  const ctx = fixture(script);
  assert.equal(ctx.FindProxyForURL('url','youtu.be'), endpoints.ai);
  assert.equal(ctx.count, 0);
  const protectedHosts = [
    'corp.example.org', 'Internal.corp.example.org.', 'abc.local', 'localhost', 'host.lan',
    'a.localhost', 'app.internal', 'corp', 'm.home.arpa', '127.0.0.1', '127.1', '::1', '[::1]'
  ];
  for (const host of protectedHosts) {
    assert.throws(() => normalizeDomain(host));
    assert.equal(routeFor(host, rules), 'normal');
    assert.equal(ctx.FindProxyForURL('https://Original.Path/Case', host), host + ' via https://Original.Path/Case');
  }
  assert.equal(ctx.count, protectedHosts.length);
});

test('Protected suffix takes precedence over parent routes and more specific built-in services in the generated PAC', t => {
  const key = 'COMPANION_PROTECTED_DOMAINS', old = process.env[key];
  t.after(() => { process.env[key] = old; });
  process.env[key] = 'Work.Example.Org., office.example.org, google.com, привет.рф';
  const rules = defaults();
  rules.custom = [{host:'example.org', route:'main'}];
  const ctx = fixture(makePac(original, rules, ports));
  for (const name of ['work.example.org', 'Docs.Office.Example.org.', 'team.work.example.org', 'gemini.google.com', 'xn--b1agh1afp.xn--p1ai']) {
    assert.equal(routeFor(name, rules), 'normal');
    assert.equal(ctx.FindProxyForURL('u', name), name + ' via u');
    assert.throws(() => normalizeDomain(name));
  }
  assert.equal(ctx.FindProxyForURL('u','notwork.example.org'), endpoints.main);
  assert.equal(ctx.FindProxyForURL('u','work.example.org.evil.net'), 'work.example.org.evil.net via u');
  for (const bad of ['foo.example.org,', 'https://corp.example.org/', 'foo.example.org:443', '*', '127.0.0.1']) {
    process.env[key] = bad;
    assert.throws(() => makePac(null, rules, ports), /COMPANION_PROTECTED_DOMAINS/);
    assert.equal(routeFor('youtube.com', rules), 'normal');
  }
  delete process.env[key];
  assert.equal(routeFor('work.example.org', rules), 'main');
});

test('Invalid hosts, credentials, ambiguous inputs, arbitrary strings and excess rules are rejected', () => {
  for (const value of [null, {}, 12, '', '*', '*.test.com', '.foo.com', '-foo.net', 'foo-.net', 'foo..net', 'foo.net..',
    'name.org/path', 'example.org:443', 'mailto:a@b.org', 'https://a:b@example.org/', 'https://@example.org', 'https:///example.org',
    'https://foo.corp.example.org/a', 'ftp://test.org/a', 'file:///foo', 'a\\b.org', 'a"b.org', 'abc.net\u0000x',
    'https://[::1]', 'https://2130706433/', '0x7f000001', 'a'.repeat(64)+'.org', 'a'.repeat(4100)]) {
    assert.throws(() => normalizeDomain(value));
  }
  const item = { host:'foo.org', route:'main' };
  for (const value of [
    null, [], {}, {groups:[],custom:[]}, {groups:{}, custom:[], extra: true}, {groups:new Date(),custom:[]},
    {groups:{evil:'ai'},custom:[]}, {groups:{youtube:'invalid'},custom:[]},
    {groups:{constructor:'ai'},custom:[]}, {groups:{},custom:[null]},
    {groups:{},custom:[{...item, route:';DIRECT'}]}, {groups:{},custom:[{...item, password:'x'}]},
    {groups:{},custom:[item, {host:'https://FOO.ORG/a',route:'ai'}]}
  ]) assert.throws(() => normalize(value));
  const custom = Array.from({length:50}, (_,n) => ({host:'h'+n+'.example.com', route:'ai'}));
  assert.equal(normalize({groups:{},custom}).custom.length, 50);
  assert.throws(() => normalize({groups:{},custom:[...custom,item]}));
});

test('Only valid proxy settings and a recognisable original script are accepted, without running it during composition', () => {
  const rules = defaults();
  for (const value of [
    null, { main:0,ai:1 }, { main:65536,ai:22 }, { main:22,ai:22 }, { main:12.3,ai:23 },
    { main:'123; DIRECT',ai:23 }
  ]) assert.throws(() => makePac(original, rules, value));
  for (const invalid of [
    undefined, '', {}, 'function other(url,host) {}','function FindProxyForURL(url,host) {',
    'var s="function FindProxyForURL(url,host) {}";','/*\nfunction FindProxyForURL(url,host) {}\n*/',
    'function parent(){function FindProxyForURL(url,host){}}', original+'\n'+original,
    makePac(original, rules, ports), ' '.repeat(1024*1024)+original
  ]) assert.throws(() => makePac(invalid, rules, ports));
  assert.doesNotThrow(() => makePac('throw Error("must not run");\n'+original, rules, ports));
  const ctx = fixture(makePac(null, rules, {main:3128, ai:8181}));
  assert.equal(ctx.FindProxyForURL('u','x.youtube.com'), 'PROXY 127.0.0.1:3128');
  assert.equal(ctx.FindProxyForURL('u','chatgpt.com'), 'PROXY 127.0.0.1:8181');
  assert.equal(ctx.FindProxyForURL('u','other.site'), 'DIRECT');
});

'use strict';
// Supply the protected DNS suffix locally. Never interpolate unchecked text into PAC code.
const workDomain = (process.env.COMPANION_WORK_DOMAIN || 'corp.example.org').trim().toLowerCase();
if (workDomain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(workDomain))
  throw Error('Invalid COMPANION_WORK_DOMAIN');
const restoreUrl = process.env.COMPANION_RESTORE_PAC || '';
if (restoreUrl) {
  const url = new URL(restoreUrl);
  if (!process.env.COMPANION_WORK_DOMAIN || url.protocol !== 'https:' || url.username || url.password ||
      url.search || url.hash || !url.hostname.endsWith('.' + workDomain) || url.href !== restoreUrl)
    throw Error('Invalid COMPANION_RESTORE_PAC');
}
const noProxy = 'localhost,127.0.0.1,::1,.local,.internal,' + workDomain + ',.' + workDomain;
const bypass = '--proxy-bypass-list=<local>;localhost;127.0.0.1;[::1];*.local;*.internal;' + workDomain + ';*.' + workDomain;
module.exports = {workDomain, restoreUrl, noProxy, bypass};
